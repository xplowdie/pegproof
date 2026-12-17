/**
 * Recomputes the six checks for the tokens given, from their own rows (by subject), the supply
 * manager's global acts and their policies' events, and stores the latest result per check. Reads
 * are grouped across tokens, so the D1 calls (each one a subrequest) do not grow with their number.
 */
import { computeChecks } from './core/all-checks.js';
import { policyIdsOf } from './core/checks.js';
import { policySubject } from './core/filters.js';
import type { DecodedLog } from './core/types.js';
import { SUPPLY_MANAGER } from './config.js';
import type { CheckName } from './core/all-checks.js';
import { latestStates } from './state.js';

interface LogRow {
  block: number;
  block_time: number;
  tx_hash: string;
  log_index: number;
  address: string;
  event: string;
  args: string;
  tx_from: string | null;
  tx_to: string | null;
  subject: string;
}

const LOG_COLS = 'block, block_time, tx_hash, log_index, address, event, args, tx_from, tx_to, subject';
/** Stored for completeness but read by no check: kept out of the per-token reads. */
const UNCHECKED_EVENTS = "'Redeemed', 'AllowanceReplenished', 'B20Created', 'Initialized'";
/** D1 binds at most 100 parameters per statement. */
const IN_CHUNK = 90;
const UPSERT_BATCH = 100;

const toDecoded = (r: LogRow): DecodedLog => ({
  block: r.block,
  blockTime: r.block_time,
  txHash: r.tx_hash,
  logIndex: r.log_index,
  address: r.address,
  event: r.event as DecodedLog['event'],
  args: JSON.parse(r.args),
  txFrom: r.tx_from,
  txTo: r.tx_to,
});

const placeholders = (n: number) => Array.from({ length: n }, () => '?').join(',');

async function inChunks<T>(values: readonly string[], query: (chunk: readonly string[], marks: string) => Promise<T[]>): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < values.length; i += IN_CHUNK) {
    const chunk = values.slice(i, i + IN_CHUNK);
    out.push(...(await query(chunk, placeholders(chunk.length))));
  }
  return out;
}

/** Checked logs by subject up to `atBlock`, grouped by subject. */
async function logsBySubject(db: D1Database, subjects: readonly string[], atBlock: number): Promise<Map<string, DecodedLog[]>> {
  const rows = await inChunks(subjects, async (chunk, marks) =>
    (
      await db
        .prepare(`SELECT ${LOG_COLS} FROM b20_logs WHERE subject IN (${marks}) AND block <= ? AND event NOT IN (${UNCHECKED_EVENTS}) ORDER BY block, log_index`)
        .bind(...chunk, atBlock)
        .all<LogRow>()
    ).results ?? []
  );
  const out = new Map<string, DecodedLog[]>();
  for (const r of rows) {
    if (!out.has(r.subject)) out.set(r.subject, []);
    out.get(r.subject)!.push(toDecoded(r));
  }
  return out;
}

/**
 * `readOk` holds the tokens whose state was read at `atBlock` this tick: their supply is checked at
 * that block. Any other token is checked at the block of its latest stored state, never past it.
 */
export async function runChecks(
  db: D1Database,
  tokens: readonly string[],
  atBlock: number,
  blockTime: number,
  readOk: ReadonlySet<string>,
  nowIso: string
): Promise<number> {
  if (tokens.length === 0) return 0;
  const states = await latestStates(db, atBlock);
  const own = await logsBySubject(db, [...tokens, 'manager'], atBlock);
  const global = own.get('manager') ?? [];
  const split = new Map(
    tokens.map((t) => {
      const mine = own.get(t) ?? [];
      const tokenLogs = mine.filter((l) => l.address === t);
      return [t, { tokenLogs, managerLogs: mine.filter((l) => l.address === SUPPLY_MANAGER), policies: policyIdsOf(tokenLogs).map(policySubject) }];
    })
  );
  const policies = await logsBySubject(db, [...new Set([...split.values()].flatMap((s) => s.policies))], atBlock);

  const upserts: D1PreparedStatement[] = [];
  let checked = 0;
  for (const token of tokens) {
    const state = states.get(token);
    if (!state) continue;
    const { tokenLogs, managerLogs, policies: ids } = split.get(token)!;
    const at = readOk.has(token) ? atBlock : state.block;
    const results = computeChecks({
      token,
      tokenLogs,
      managerLogs,
      globalManagerLogs: global,
      policyLogs: ids.flatMap((p) => policies.get(p) ?? []),
      state,
      atBlock: at,
      atTime: readOk.has(token) ? blockTime : state.block_time,
    });
    for (const [name, result] of Object.entries(results)) {
      upserts.push(
        db
          .prepare(
            `INSERT INTO b20_checks (address, check_name, as_of_block, result, updated_at) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(address, check_name) DO UPDATE SET as_of_block = excluded.as_of_block, result = excluded.result, updated_at = excluded.updated_at`
          )
          .bind(token, name, at, JSON.stringify(storedResult(name as CheckName, result)), nowIso)
      );
    }
    checked++;
  }
  for (let i = 0; i < upserts.length; i += UPSERT_BATCH) await db.batch(upserts.slice(i, i + UPSERT_BATCH));
  return checked;
}

/**
 * What b20_checks keeps of a check: its result, except the admin check's list, kept as its count. Each
 * token's list repeats the supply manager's global acts and the events of the policies many tokens share:
 * 173 lists held 50.2 MB on 2026-12-02, and only the count is read (the public summary's admin_events).
 * The list can be recomputed from b20_logs at any time (adminCheck).
 */
export function storedResult(name: CheckName, result: unknown): unknown {
  return name === 'admin' ? { events: (result as readonly unknown[]).length } : result;
}

/**
 * Ready tokens whose stored checks are older than something stored about them: their own logs or
 * state, the supply manager's global acts, or the events of a policy they use. Read from the
 * database, so a change ingested on a tick that ran no checks is still picked up later.
 */
export async function dueTokens(db: D1Database, ready: readonly string[]): Promise<string[]> {
  if (ready.length === 0) return [];
  type KB = { k: string; b: number };
  const marks = placeholders(Math.min(ready.length, IN_CHUNK));
  const due: string[] = [];
  for (let i = 0; i < ready.length; i += IN_CHUNK) {
    const chunk = ready.slice(i, i + IN_CHUNK);
    const m = chunk.length === IN_CHUNK ? marks : placeholders(chunk.length);
    const [checked, states, logs, manager, policyLast, policyRows] = await db.batch([
      db.prepare(`SELECT address AS k, MIN(as_of_block) AS b FROM b20_checks WHERE address IN (${m}) GROUP BY address`).bind(...chunk),
      db.prepare(`SELECT address AS k, MAX(block) AS b FROM b20_state WHERE address IN (${m}) GROUP BY address`).bind(...chunk),
      // One index seek per token (SQLite's MIN/MAX optimisation), not a scan of its history.
      db.prepare(`SELECT address AS k, (SELECT MAX(block) FROM b20_logs WHERE subject = b20_tokens.address) AS b FROM b20_tokens WHERE address IN (${m})`).bind(...chunk),
      db.prepare("SELECT MAX(block) AS b FROM b20_logs WHERE subject = 'manager'"),
      // A range, not LIKE: the subject index is binary-collated, so LIKE would scan it.
      db.prepare("SELECT subject AS k, MAX(block) AS b FROM b20_logs WHERE subject >= 'policy:' AND subject < 'policy;' GROUP BY subject"),
      db.prepare(`SELECT ${LOG_COLS} FROM b20_logs WHERE event = 'PolicyUpdated' AND subject IN (${m})`).bind(...chunk),
    ]);
    const map = (r: D1Result | undefined) => new Map(((r?.results ?? []) as KB[]).map((x) => [x.k, x.b ?? 0]));
    const checkedAt = map(checked);
    const lastState = map(states);
    const lastLog = map(logs);
    const lastManager = ((manager?.results ?? []) as { b: number | null }[])[0]?.b ?? 0;
    const lastPolicy = map(policyLast);
    const policyLogs = new Map<string, DecodedLog[]>();
    for (const r of (policyRows?.results ?? []) as LogRow[]) {
      if (!policyLogs.has(r.subject)) policyLogs.set(r.subject, []);
      policyLogs.get(r.subject)!.push(toDecoded(r));
    }
    for (const t of chunk) {
      const at = checkedAt.get(t);
      const subjects = policyIdsOf(policyLogs.get(t) ?? []).map(policySubject);
      const last = Math.max(lastLog.get(t) ?? 0, lastState.get(t) ?? 0, lastManager, ...subjects.map((p) => lastPolicy.get(p) ?? 0));
      if (at === undefined || last > at) due.push(t);
    }
  }
  return due;
}
