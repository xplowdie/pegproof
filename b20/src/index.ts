/**
 * The B20 monitor's tick, every 10 minutes: Coinbase's list (once a day), the finalized block, log
 * ingestion, the backfill of tokens tracked later, pinned state, and the checks of every token with
 * something new. No fetch handler: nothing here is public.
 */
import { addCounts } from './core/decode.js';
import { syncList, syncOffList } from './list.js';
import { finalizedBlock, RpcRefused } from './rpc.js';
import { backfillNewTokens, ingestTick, readCursor } from './ingest.js';
import { stateTick } from './state.js';
import { allowanceTick } from './allowance.js';
import { dueTokens, runChecks } from './run-checks.js';
import { sleepOf, type Deps, type Env } from './env.js';
import { storePublicSummary } from './public-summary-store.js';
import { marketTick } from './market-store.js';

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * last_error is readable with a D1 read token and lands in the daily report: the RPC URL (a keyed
 * provider carries its key in the path), that key alone, and the HyperSync token never reach it.
 */
export function redact(text: string, env: Pick<Env, 'BASE_RPC' | 'HYPERSYNC_TOKEN'>): string {
  let key = '';
  try {
    key = new URL(env.BASE_RPC).pathname.split('/').filter(Boolean).pop() ?? '';
  } catch {
    // Not a URL (unset before the secret is put): nothing of it to hide.
  }
  const secrets: [string | undefined, string][] = [[env.BASE_RPC, '<BASE_RPC>'], [key, '<BASE_RPC key>'], [env.HYPERSYNC_TOKEN, '<HYPERSYNC_TOKEN>']];
  return secrets.reduce((t, [secret, label]) => (secret && secret.length >= 8 ? t.split(secret).join(label) : t), text);
}

async function setMeta(db: D1Database, values: Record<string, string | number>): Promise<void> {
  await db.batch(
    Object.entries(values).map(([k, v]) =>
      db.prepare('INSERT INTO b20_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(k, String(v))
    )
  );
}

export async function runTick(env: Env, deps: Deps, nowIso: string): Promise<void> {
  const db = env.DB;
  const sleep = sleepOf(deps);
  const errors: string[] = [];
  try {
    if (!(await syncList(db, nowIso, deps.fetchFn))) errors.push('Coinbase list fetch failed');
  } catch (e) {
    errors.push(`list: ${message(e)}`);
  }

  let fin: { number: number; timestamp: number };
  try {
    fin = await finalizedBlock(env.BASE_RPC, deps.fetchFn, sleep);
  } catch (e) {
    errors.push(`finalized block: ${message(e)}`);
    await setMeta(db, { last_tick_at: nowIso, last_error: redact(errors.join('; '), env) });
    return;
  }

  // Logs that matched the filters but no known event, per address: no check uses them.
  const undecoded = new Map<string, number>();
  let rpcRefused = false;
  try {
    await ingestTick(db, env, deps, fin.number, undecoded);
  } catch (e) {
    rpcRefused ||= e instanceof RpcRefused;
    errors.push(`ingest: ${message(e)}`);
  }
  // After the ingest, so a token created this tick is found; before the backfill, so it starts at once.
  try {
    await syncOffList(db, nowIso);
  } catch (e) {
    errors.push(`off-list: ${message(e)}`);
  }
  try {
    await backfillNewTokens(db, env, deps, undecoded);
  } catch (e) {
    errors.push(`backfill: ${message(e)}`);
  }

  // Off-list tokens are tracked for their logs only: no state read and no checks, which keeps the tick
  // within its subrequests whatever their number.
  const tokens = (await db.prepare('SELECT address, backfilled_to, backfill_target FROM b20_tokens WHERE address NOT IN (SELECT address FROM b20_off_list) ORDER BY address').all<{ address: string; backfilled_to: number; backfill_target: number }>()).results ?? [];
  let readOk = new Set<string>();
  let allowanceChanged = false;
  if (!rpcRefused) {
    try {
      readOk = await stateTick(db, env.BASE_RPC, tokens.map((t) => t.address), fin, deps.fetchFn, sleep);
    } catch (e) {
      rpcRefused ||= e instanceof RpcRefused;
      errors.push(`state: ${message(e)}`);
    }
  }
  // After a refusal (a 429 or a challenge, retried once) the tick makes no further RPC call.
  if (!rpcRefused) {
    try {
      allowanceChanged = await allowanceTick(db, env.BASE_RPC, fin, deps.fetchFn, sleep);
    } catch (e) {
      rpcRefused ||= e instanceof RpcRefused;
      errors.push(`allowance: ${message(e)}`);
    }
  }

  // Checks only once the ingest has reached the finalized block, for tokens whose history is complete
  // and whose checks are older than something stored about them (dueTokens reads that from D1).
  const cursor = await readCursor(db, nowIso);
  let checked = 0;
  if (cursor >= fin.number) {
    try {
      const due = await dueTokens(db, tokens.filter((t) => t.backfilled_to >= t.backfill_target).map((t) => t.address));
      checked = await runChecks(db, due, fin.number, fin.timestamp, readOk, nowIso);
    } catch (e) {
      errors.push(`checks: ${message(e)}`);
    }
  }

  // A rebuild that failed is owed to the next tick: the reason it was due (a check run, an allowance read
  // worth publishing) is spent once this tick ends, and nothing else would bring it back.
  const owed = (await db.prepare("SELECT 1 AS owed FROM b20_meta WHERE key = 'summary_dirty'").first()) !== null;
  let summaryFailed = false;
  try {
    await storePublicSummary(db, checked, nowIso, allowanceChanged || owed);
    if (owed) await db.prepare("DELETE FROM b20_meta WHERE key = 'summary_dirty'").run();
  } catch (e) {
    summaryFailed = true;
    errors.push(`summary: ${message(e)}`);
  }

  // Coinbase's value estimate: DefiLlama's prices once an hour (src/market-store.ts). Its failures are
  // its own (market_error): a price source going quiet is not a B20 error.
  let marketFailed: string | null = null;
  try {
    await marketTick(db, deps.fetchFn, nowIso);
  } catch (e) {
    marketFailed = redact(`market: ${message(e)}`, env).slice(0, 200);
  }

  const meta: Record<string, string | number> = { last_tick_at: nowIso, last_block: cursor, finalized: fin.number, tokens: tokens.length, checks: checked, last_error: redact(errors.join('; '), env) };
  if (summaryFailed) meta.summary_dirty = 1;
  if (marketFailed !== null) meta.market_error = marketFailed;
  if (undecoded.size > 0) {
    const prev = await db.prepare("SELECT value FROM b20_meta WHERE key = 'undecoded_logs'").first<{ value: string }>();
    const total = new Map<string, number>(Object.entries(prev ? (JSON.parse(prev.value) as Record<string, number>) : {}));
    addCounts(total, undecoded);
    meta.undecoded_logs = JSON.stringify(Object.fromEntries(total));
  }
  await setMeta(db, meta);
}

/**
 * workerd rejects fetch called as a method of another object ("Illegal invocation"), as
 * fetchLogs({ fetchFn }) does: the wrapper calls the global fetch the same way however it is invoked.
 */
export const workerDeps = (): Deps => ({ fetchFn: (input, init) => fetch(input, init) });

export default {
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    await runTick(env, workerDeps(), new Date(controller.scheduledTime).toISOString());
  },
};
