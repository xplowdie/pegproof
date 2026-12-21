/**
 * Reads Robinhood's role registry each tick into `control_events`, through HyperSync: the worker's own
 * eth_getLogs is mostly refused by the public RPC (the ledger's ingest goes through the relay for
 * that reason). The first passes load the whole history since the registry's first event; only events
 * read after the record first reached the anchor raise an alert, so history never floods Telegram.
 * The same request carries the registry tokens' multiplier events into `multiplier_events`: they raise
 * no alert, the morning report lists the split-sized ones.
 */
import { fitAlert } from './alerts.js';
import {
  CONTROL_TOPICS,
  MULTIPLIER_TOPICS,
  REGISTRY_FIRST_BLOCK,
  ROLE_REGISTRY,
  decodeControlLog,
  decodeMultiplierLog,
  type ControlEvent,
  type HyperLog,
  type MultiplierEvent,
} from './control-events.js';
import type { Env } from './env.js';

export const CONTROL_CURSOR_KEY = 'control_events_cursor';
export const CONTROL_LIVE_KEY = 'control_events_live';
/** When a read last succeeded: the record's own time, so a read that keeps failing shows as behind. */
export const CONTROL_READ_AT_KEY = 'control_events_read_at';
export const CONTROL_PAGES_PER_TICK = 3;
export const HYPERSYNC_RH_URL_DEFAULT = 'https://4663.hypersync.xyz/query';
/** The tick's detectors share its wall time: no request may hold it, and a 429 waits for the next tick. */
const REQUEST_TIMEOUT_MS = 10_000;
const READ_BUDGET_MS = 15_000;
/** D1 binds at most 100 parameters per statement: two per key. */
const KEYS_PER_SELECT = 45;

export class HyperSyncRateLimited extends Error {
  constructor() {
    super('HyperSync rate limit (HTTP 429)');
    this.name = 'HyperSyncRateLimited';
  }
}


interface Chunk {
  logs?: HyperLog[];
  blocks?: { number: number | string; timestamp: string | number }[];
}

async function meta(db: D1Database, key: string): Promise<string | null> {
  return (await db.prepare('SELECT value FROM collector_meta WHERE key = ?').bind(key).first<{ value: string }>())?.value ?? null;
}
const setMeta = (db: D1Database, key: string, value: string) =>
  db.prepare('INSERT INTO collector_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(key, value);

async function query(url: string, token: string, body: string, fetchFn: typeof fetch): Promise<{ data?: Chunk[]; next_block: number }> {
  const res = await fetchFn(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (res.status === 429) throw new HyperSyncRateLimited();
  // The body is never echoed: a server could repeat the bearer token in an error page.
  if (!res.ok) throw new Error(`HyperSync answered HTTP ${res.status}`);
  return (await res.json()) as { data?: Chunk[]; next_block: number };
}

/** The events of `events` not stored yet, read before the batch that stores them. */
async function unseen(db: D1Database, events: readonly ControlEvent[]): Promise<ControlEvent[]> {
  const stored = new Set<string>();
  for (let i = 0; i < events.length; i += KEYS_PER_SELECT) {
    const chunk = events.slice(i, i + KEYS_PER_SELECT);
    const where = chunk.map(() => '(tx_hash = ? AND log_index = ?)').join(' OR ');
    const rows =
      (await db
        .prepare(`SELECT tx_hash, log_index FROM control_events WHERE ${where}`)
        .bind(...chunk.flatMap((e) => [e.tx_hash, e.log_index]))
        .all<{ tx_hash: string; log_index: number }>()).results ?? [];
    for (const r of rows) stored.add(`${r.tx_hash}:${r.log_index}`);
  }
  return events.filter((e) => !stored.has(`${e.tx_hash}:${e.log_index}`));
}

const eventWords = (e: ControlEvent) => `${e.event}${e.account ? ` ${e.account}` : ''}${e.role ? ` (${e.role})` : ''} at block ${e.block}, tx ${e.tx_hash}`;
const ALERT_EVENTS = 5;

/** One review alert for a page's news, however many events it holds. */
function alertText(fresh: readonly ControlEvent[]): string {
  const listed = fresh.slice(0, ALERT_EVENTS).map(eventWords).join('; ');
  const more = fresh.length > ALERT_EVENTS ? `; and ${fresh.length - ALERT_EVENTS} more` : '';
  return `Robinhood role registry: ${fresh.length === 1 ? '1 new event' : `${fresh.length} new events`}: ${listed}${more}`;
}

/**
 * Reads the registry from the stored cursor up to `anchorBlock`, at most CONTROL_PAGES_PER_TICK pages
 * and READ_BUDGET_MS. Without HYPERSYNC_TOKEN it reads nothing. A 429, an error or a timeout throws and
 * leaves the cursor and the read time; a page whose logs come without block times throws before
 * anything is stored. Once live, each page's new events are one alert, stored in the same batch. The
 * registry tokens' multiplier events go in that batch too; `multipliers` counts the rows they added.
 */
export async function readControlEvents(
  db: D1Database,
  env: Env,
  fetchFn: typeof fetch,
  anchorBlock: number,
  nowIso: string
): Promise<{ inserted: number; multipliers: number; cursor: number; live: boolean }> {
  let cursor = Number((await meta(db, CONTROL_CURSOR_KEY)) ?? REGISTRY_FIRST_BLOCK - 1);
  const liveBefore = (await meta(db, CONTROL_LIVE_KEY)) === '1';
  let live = liveBefore;
  const token = env.HYPERSYNC_TOKEN;
  if (!token) return { inserted: 0, multipliers: 0, cursor, live };
  if (cursor >= anchorBlock) {
    // Caught up and nothing new to read: the record is current as of now.
    await setMeta(db, CONTROL_READ_AT_KEY, nowIso).run();
    return { inserted: 0, multipliers: 0, cursor, live };
  }

  const tokens = new Set(
    ((await db.prepare('SELECT address FROM tokens').all<{ address: string }>()).results ?? []).map((r) => r.address.toLowerCase())
  );
  const selections: { address: string[]; topics: string[][] }[] = [{ address: [ROLE_REGISTRY], topics: [Object.values(CONTROL_TOPICS)] }];
  if (tokens.size > 0) selections.push({ address: [...tokens], topics: [Object.values(MULTIPLIER_TOPICS)] });

  const url = env.HYPERSYNC_RH_URL ?? HYPERSYNC_RH_URL_DEFAULT;
  const started = Date.now();
  let inserted = 0;
  let multipliers = 0;
  for (let page = 0; page < CONTROL_PAGES_PER_TICK && cursor < anchorBlock && Date.now() - started < READ_BUDGET_MS; page++) {
    const from = cursor + 1;
    const body = JSON.stringify({
      from_block: from,
      to_block: anchorBlock + 1,
      logs: selections,
      field_selection: {
        block: ['number', 'timestamp'],
        log: ['block_number', 'transaction_hash', 'log_index', 'address', 'data', 'topic0', 'topic1', 'topic2', 'topic3'],
      },
    });
    const json = await query(url, token, body, fetchFn);
    const times = new Map<number, string>();
    for (const c of json.data ?? [])
      for (const b of c.blocks ?? []) times.set(Number(b.number), new Date(Number(BigInt(b.timestamp)) * 1000).toISOString());
    const events: ControlEvent[] = [];
    const changes: MultiplierEvent[] = [];
    for (const c of json.data ?? [])
      for (const l of c.logs ?? []) {
        const ts = times.get(Number(l.block_number));
        if (!ts) throw new Error(`HyperSync page without a block time for block ${l.block_number}`);
        const log = { ...l, block_number: Number(l.block_number), log_index: Number(l.log_index) };
        const e = decodeControlLog(log, ts);
        if (e) events.push(e);
        const m = decodeMultiplierLog(log, ts, tokens);
        if (m) changes.push(m);
      }

    const next = Math.min(Number(json.next_block), anchorBlock + 1);
    if (!(next > from)) break;
    // Only what is read after the record first reached the anchor is news; its alert goes in the same
    // batch as the rows, so a failure loses neither alone.
    const fresh = liveBefore && events.length > 0 ? await unseen(db, events) : [];
    const stmts = events.map((e) =>
      db
        .prepare('INSERT OR IGNORE INTO control_events (tx_hash, log_index, block, ts, contract, event, role, account, sender) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(e.tx_hash, e.log_index, e.block, e.ts, e.contract, e.event, e.role, e.account, e.sender)
    );
    for (const m of changes)
      stmts.push(
        db
          .prepare('INSERT OR IGNORE INTO multiplier_events (tx_hash, log_index, block, ts, token, event, old, new, effective_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .bind(m.tx_hash, m.log_index, m.block, m.ts, m.token, m.event, m.old, m.new, m.effective_at)
      );
    cursor = next - 1;
    const reachedAnchor = cursor >= anchorBlock;
    stmts.push(setMeta(db, CONTROL_CURSOR_KEY, String(cursor)), setMeta(db, CONTROL_READ_AT_KEY, nowIso));
    if (reachedAnchor && !live) stmts.push(setMeta(db, CONTROL_LIVE_KEY, '1'));
    if (fresh.length > 0)
      stmts.push(
        db
          .prepare("INSERT INTO alerts_outbox (ts, severity, message, delivered, alert_type, token_id) VALUES (?, 'review', ?, 0, 'control_events', NULL)")
          .bind(nowIso, fitAlert(alertText(fresh)))
      );
    const results = await db.batch(stmts);
    inserted += liveBefore ? fresh.length : events.filter((_, i) => (results[i]?.meta.changes ?? 0) > 0).length;
    multipliers += changes.filter((_, i) => (results[events.length + i]?.meta.changes ?? 0) > 0).length;
    if (reachedAnchor) live = true;
  }
  return { inserted, multipliers, cursor, live };
}
