import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { createPublicClient, http } from 'viem';

/**
 * Writes Robinhood Chain's UTC day boundaries as SQL for the chain_days table: for every day in
 * [--from-day, --to-day], the first block whose timestamp is at or after 00:00 UTC. The daily
 * series needs a block for every day since launch, and before the collector's first snapshot the
 * database holds no block times at all. INSERT OR REPLACE, so these exact boundaries win over the
 * approximate ones the collector records from its own snapshots.
 *
 * The public RPC answers sustained traffic above about 3 requests per second with a Cloudflare
 * challenge page, so block reads are paced (RH_PACE_MS, default 1000 ms) and a rejected request
 * aborts the run instead of being retried.
 *
 * Usage: npx tsx collector/scripts/gen-chain-days.ts --from-day 2026-06-30 --to-day 2026-10-06 --out chain-days.sql
 * Then review the file and apply it: npx wrangler d1 execute pegproof --remote --file=chain-days.sql
 */

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function utcDays(fromDay: string, toDay: string): string[] {
  if (!DAY_RE.test(fromDay) || !DAY_RE.test(toDay) || fromDay > toDay) throw new Error(`bad day range ${fromDay}..${toDay}`);
  const out: string[] = [];
  for (let t = Date.parse(`${fromDay}T00:00:00.000Z`); ; t += 86_400_000) {
    const day = new Date(t).toISOString().slice(0, 10);
    out.push(day);
    if (day === toDay) return out;
  }
}

/** Smallest block in [lo, hi] whose timestamp is >= targetSec, assuming timestamps never decrease
 * with height. Returns hi when no lower block qualifies. */
export async function firstBlockAtOrAfter(
  targetSec: number,
  lo: bigint,
  hi: bigint,
  timestampOf: (n: bigint) => Promise<number>
): Promise<bigint> {
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if ((await timestampOf(mid)) >= targetSec) hi = mid;
    else lo = mid + 1n;
  }
  return lo;
}

export function chainDaysSql(rows: readonly { day: string; block: bigint }[]): string {
  for (const r of rows) if (!DAY_RE.test(r.day)) throw new Error(`bad day ${r.day}`);
  return rows.map((r) => `INSERT OR REPLACE INTO chain_days (day, block) VALUES ('${r.day}', ${r.block.toString()});`).join('\n') + '\n';
}

const CHALLENGE_RE = /just a moment|cloudflare|\b403\b/i;
const TRANSIENT_RE = /fetch failed|network|econnreset|etimedout|econnrefused|enotfound|socket hang up|timed out|timeout/i;

function errorChain(e: unknown): { status?: number; name?: string; message: string }[] {
  const out: { status?: number; name?: string; message: string }[] = [];
  for (let cur: unknown = e, n = 0; cur && n < 6; n++) {
    const o = cur as { status?: unknown; name?: unknown; message?: unknown; cause?: unknown };
    out.push({
      status: typeof o.status === 'number' ? o.status : undefined,
      name: typeof o.name === 'string' ? o.name : undefined,
      message: typeof o.message === 'string' ? o.message : String(cur),
    });
    cur = o.cause;
  }
  return out;
}

/** A 403 or a Cloudflare challenge page: the pace is too fast, so the run must stop, not retry. */
export function isChallenge(e: unknown): boolean {
  return errorChain(e).some((x) => x.status === 403 || CHALLENGE_RE.test(x.message));
}

/** Rate limits (429), server errors (5xx), timeouts and dropped connections; never a challenge. */
export function isTransient(e: unknown): boolean {
  if (isChallenge(e)) return false;
  return errorChain(e).some(
    (x) => x.status === 429 || (x.status !== undefined && x.status >= 500) || x.name === 'TimeoutError' || TRANSIENT_RE.test(x.message)
  );
}

/** Runs call, retrying transient failures up to extraAttempts more times with a fixed backoff. */
export async function withRetry<T>(
  call: () => Promise<T>,
  opts: { extraAttempts: number; backoffMs: number; sleep?: (ms: number) => Promise<void> }
): Promise<T> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (e) {
      if (attempt >= opts.extraAttempts || !isTransient(e)) throw e;
      await sleep(opts.backoffMs);
    }
  }
}

/** RH_PACE_MS in milliseconds; unset or empty means the 1000 ms default. */
export function paceMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 1_000;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`bad RH_PACE_MS ${raw}`);
  return n;
}

export function parseArgs(argv: readonly string[]): { fromDay?: string; toDay?: string; out?: string } {
  const arg = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  return { fromDay: arg('--from-day'), toDay: arg('--to-day'), out: arg('--out') };
}

async function main(): Promise<void> {
  const { fromDay, toDay, out } = parseArgs(process.argv.slice(2));
  if (!fromDay || !toDay || !out) {
    console.error('usage: npx tsx collector/scripts/gen-chain-days.ts --from-day YYYY-MM-DD --to-day YYYY-MM-DD --out <file.sql>');
    process.exit(2);
  }
  const days = utcDays(fromDay, toDay);
  const rpc = process.env.RH_RPC ?? 'https://rpc.mainnet.chain.robinhood.com';
  const pace = paceMs(process.env.RH_PACE_MS);
  // The client does not retry on its own: withRetry below retries transient failures only.
  const client = createPublicClient({ transport: http(rpc, { retryCount: 0, timeout: 30_000 }) });
  const read = async <T>(what: string, call: () => Promise<T>): Promise<T> => {
    try {
      return await withRetry(call, { extraAttempts: 2, backoffMs: 10_000 });
    } catch (e) {
      const hint = isChallenge(e) ? 'HTTP 403 / "Just a moment" challenge: stop and raise RH_PACE_MS' : 'transient retries exhausted or non-retryable error';
      throw new Error(`RPC request failed reading ${what} (${hint}): ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const cache = new Map<bigint, number>();
  const rows: { day: string; block: bigint }[] = [];
  try {
    const head = await read('the head block number', () => client.getBlockNumber());
    const timestampOf = async (n: bigint): Promise<number> => {
      const hit = cache.get(n);
      if (hit !== undefined) return hit;
      const block = await read(`block ${n}`, () => client.getBlock({ blockNumber: n }));
      const ts = Number(block.timestamp);
      cache.set(n, ts);
      await new Promise((r) => setTimeout(r, pace));
      return ts;
    };
    let lo = 0n;
    for (const day of days) {
      const target = Date.parse(`${day}T00:00:00.000Z`) / 1000;
      if ((await timestampOf(head)) < target) break; // that day has not started on chain yet
      const block = await firstBlockAtOrAfter(target, lo, head, timestampOf);
      rows.push({ day, block });
      lo = block;
      console.log(`${day} ${block}`);
    }
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    if (rows.length > 0) {
      fs.writeFileSync(out, chainDaysSql(rows));
      const last = rows[rows.length - 1].day;
      console.error(`wrote ${rows.length} completed days to ${out}; last day completed: ${last}; resume with --from-day ${last}`);
    } else {
      console.error('no day completed; nothing written');
    }
    process.exit(1);
  }
  fs.writeFileSync(out, chainDaysSql(rows));
  console.log(`wrote ${rows.length} days to ${out}`);
}

if (path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1] ?? '')) {
  await main();
}
