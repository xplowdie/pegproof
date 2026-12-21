/**
 * Reads and writes of the pegproof-solana database. Many rows go in one statement through json_each
 * (D1 binds at most 100 parameters, and each statement counts against the invocation's query budget),
 * and each read's writes go in one batch, so a tick leaves either all of its rows or none.
 */
import { chunkArray } from '../../collector/src/d1-batch.js';
import type { Disagreement } from './core/crosscheck.js';
import { rowToUse, USE_COLUMNS, type UseRow } from './core/rows.js';
import type { StoredChange, SolIssuerSummary, SummaryRecent } from './core/summary.js';
import { POWER_FIELD, POWER_FIELDS, WATCHED_POWERS, type Issuer, type KeyUse, type ListedMint, type MintPowers } from './core/types.js';
import { SOLANA_MINTS } from './lists.gen.js';

const ROWS_PER_STATEMENT = 400;
const LISTED = new Map<string, ListedMint>(SOLANA_MINTS.map((m) => [m.mint, m]));

export const listedOf = (mint: string): ListedMint | undefined => LISTED.get(mint);

/** `INSERT INTO table (cols) SELECT json_extract(value, '$.col')… FROM json_each(?1)`, one statement per
 * chunk of rows. `upsertOn` makes it update every other column on a conflict of that key. */
function jsonInsert(db: D1Database, table: string, cols: readonly string[], rows: readonly object[], opts: { upsertOn?: string; orIgnore?: boolean } = {}): D1PreparedStatement[] {
  const select = cols.map((c) => `json_extract(value, '$.${c}')`).join(', ');
  const conflict = opts.upsertOn
    ? ` WHERE true ON CONFLICT(${opts.upsertOn}) DO UPDATE SET ${cols.filter((c) => c !== opts.upsertOn).map((c) => `${c} = excluded.${c}`).join(', ')}`
    : '';
  const sql = `INSERT${opts.orIgnore ? ' OR IGNORE' : ''} INTO ${table} (${cols.join(', ')}) SELECT ${select} FROM json_each(?1)${conflict}`;
  return chunkArray(rows, ROWS_PER_STATEMENT).map((part) => db.prepare(sql).bind(JSON.stringify(part)));
}

export const setMeta = (db: D1Database, key: string, value: string): D1PreparedStatement =>
  db.prepare('INSERT INTO sol_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(key, value);

/** These sol_meta keys, in one statement; a key not set is absent from the map. */
export async function getMetas(db: D1Database, keys: readonly string[]): Promise<Map<string, string>> {
  const rows = (await db.prepare(`SELECT key, value FROM sol_meta WHERE key IN (${keys.map(() => '?').join(', ')})`).bind(...keys).all<{ key: string; value: string }>()).results;
  return new Map(rows.map((r) => [r.key, r.value]));
}

export const getMeta = async (db: D1Database, key: string): Promise<string | null> => (await getMetas(db, [key])).get(key) ?? null;

/** The latest stored powers of every mint, with its latest supply. */
export async function loadStates(db: D1Database): Promise<Map<string, MintPowers>> {
  const rows = (await db.prepare('SELECT s.mint, s.powers_json, p.supply FROM sol_state s LEFT JOIN sol_supply p ON p.mint = s.mint').all<{ mint: string; powers_json: string; supply: string | null }>()).results;
  return new Map(rows.map((r) => [r.mint, { ...(JSON.parse(r.powers_json) as MintPowers), supply: r.supply }]));
}

/** One read's writes: the states seen for the first time or changed (the `changes` say which), the
 * supplies that moved, the changes, and when the read was made. */
export async function saveRead(db: D1Database, states: readonly MintPowers[], prev: ReadonlyMap<string, MintPowers>, changes: readonly StoredChange[], slot: number, readAt: string): Promise<void> {
  const changed = new Set(changes.map((c) => c.mint));
  // A stored row that predates a field is rewritten once with it, so that field's next change is seen.
  const behind = (s: MintPowers) => {
    const stored = prev.get(s.mint);
    return !!stored && POWER_FIELDS.some((f) => f in s && !(f in stored));
  };
  const stateRows = states
    .filter((s) => !prev.has(s.mint) || changed.has(s.mint) || behind(s))
    .map((s) => ({ mint: s.mint, issuer: LISTED.get(s.mint)?.issuer ?? '', symbol: LISTED.get(s.mint)?.symbol ?? '', powers_json: JSON.stringify({ ...s, supply: null }), slot, read_at: readAt }));
  const supplyRows = states.filter((s) => !prev.has(s.mint) || prev.get(s.mint)!.supply !== s.supply).map((s) => ({ mint: s.mint, supply: s.supply, slot, read_at: readAt }));
  const changeRows = changes.map((c) => ({ ...c, issuer: LISTED.get(c.mint)?.issuer ?? '' }));
  await db.batch([
    ...jsonInsert(db, 'sol_state', ['mint', 'issuer', 'symbol', 'powers_json', 'slot', 'read_at'], stateRows, { upsertOn: 'mint' }),
    ...jsonInsert(db, 'sol_supply', ['mint', 'supply', 'slot', 'read_at'], supplyRows, { upsertOn: 'mint' }),
    ...jsonInsert(db, 'sol_changes', ['mint', 'symbol', 'issuer', 'kind', 'field', 'old', 'new', 'slot', 'seen_at'], changeRows),
    setMeta(db, 'last_read_slot', String(slot)),
    setMeta(db, 'last_read_at', readAt),
  ]);
}

const insertKey = (db: D1Database, key: string, issuer: Issuer, powers: string, sinceSlot: number | null, now: string, orIgnore = false): D1PreparedStatement =>
  db
    .prepare(`INSERT${orIgnore ? ' OR IGNORE' : ''} INTO sol_keys (key, issuer, powers, last_signature, since_slot, first_seen_at, updated_at) VALUES (?, ?, ?, NULL, ?, ?, ?)`)
    .bind(key, issuer, powers, sinceSlot, now, now);

/** Adds the mint, freeze, pause and delegate keys of these states that are not watched yet, starting
 * at `sinceSlot` (null only on the very first read: start at their newest signature), and refreshes
 * the powers of those already watched. Returns the keys added. */
export async function syncKeys(db: D1Database, states: readonly MintPowers[], now: string, sinceSlot: number | null): Promise<string[]> {
  const want = new Map<string, { issuer: Issuer; powers: Set<string> }>();
  for (const s of states) {
    const issuer = LISTED.get(s.mint)?.issuer;
    if (!issuer || s.program === 'missing') continue;
    for (const power of WATCHED_POWERS) {
      const k = s[POWER_FIELD[power]];
      if (typeof k !== 'string') continue;
      const w = want.get(k) ?? { issuer, powers: new Set<string>() };
      w.powers.add(power);
      want.set(k, w);
    }
  }
  const existing = new Set((await db.prepare('SELECT key FROM sol_keys').all<{ key: string }>()).results.map((r) => r.key));
  const added: string[] = [];
  const stmts: D1PreparedStatement[] = [];
  for (const [key, w] of want) {
    const powers = [...w.powers].sort().join('+');
    if (existing.has(key)) stmts.push(db.prepare('UPDATE sol_keys SET powers = ?, updated_at = ? WHERE key = ?').bind(powers, now, key));
    else {
      added.push(key);
      stmts.push(insertKey(db, key, w.issuer, powers, sinceSlot, now));
    }
  }
  if (stmts.length) await db.batch(stmts);
  return added;
}

/** The issuer's newest 10 transactions with freezes, thaws, pauses, resumes or authority changes, one row
 * per transaction and kind with how many there were. Its kind list must read exactly as the WHERE of the
 * partial index sol_uses_notable (schema.sql), or SQLite stops using it. */
export const NOTABLE_SQL = `SELECT ${USE_COLUMNS}, COUNT(*) AS n FROM sol_uses WHERE issuer = ? AND kind IN ('freeze', 'thaw', 'pause', 'resume', 'set_authority') AND failed = 0 GROUP BY signature, kind ORDER BY MAX(slot) DESC LIMIT 10`;

/** What the issuer's summary needs besides the states. */
export async function recentForSummary(db: D1Database, issuer: Issuer, nowIso: string): Promise<SummaryRecent> {
  const now = Math.floor(Date.parse(nowIso) / 1000);
  const dayAgoIso = new Date((now - 86_400) * 1000).toISOString();
  const [uses, vias, created, changes, mult, xcheck, changesTotal, backlog, notable] = await db.batch([
    db.prepare(`SELECT ${USE_COLUMNS} FROM sol_uses WHERE issuer = ? AND block_time >= ?`).bind(issuer, now - 86_400),
    // Each watched key's last use, one index seek per key (sol_uses_key_slot), not the issuer's whole history.
    db
      .prepare(
        "SELECT k.key, (SELECT u.via FROM sol_uses u WHERE u.key = k.key AND u.failed = 0 AND u.kind != 'create_mint' ORDER BY u.slot DESC LIMIT 1) AS via FROM sol_keys k WHERE k.issuer = ?",
      )
      .bind(issuer),
    db.prepare(`SELECT ${USE_COLUMNS} FROM sol_uses WHERE issuer = ? AND kind = 'create_mint' AND failed = 0 ORDER BY slot DESC LIMIT 20`).bind(issuer),
    // Who holds what, and mints gone or back: multiplier rows (two or three per update, on many tokens at
    // once) would push a key change out of the last 20, so they are counted instead.
    db.prepare("SELECT mint, kind, field, old, new, symbol, slot, seen_at FROM sol_changes WHERE issuer = ? AND kind IN ('power', 'missing', 'back') ORDER BY id DESC LIMIT 20").bind(issuer),
    db.prepare("SELECT COUNT(DISTINCT mint || ':' || slot) AS n FROM sol_changes WHERE issuer = ? AND kind = 'multiplier' AND seen_at >= ?").bind(issuer, dayAgoIso),
    db.prepare("SELECT key, value FROM sol_meta WHERE key IN ('xcheck_at', 'xcheck_confirmed')"),
    db.prepare("SELECT COUNT(*) AS n FROM sol_changes WHERE issuer = ? AND kind IN ('power', 'missing', 'back')").bind(issuer),
    db.prepare('SELECT key, backlog AS waiting FROM sol_keys WHERE issuer = ? AND backlog > 0 ORDER BY backlog DESC').bind(issuer),
    db.prepare(NOTABLE_SQL).bind(issuer),
  ]);
  const meta = new Map((xcheck.results as { key: string; value: string }[]).map((r) => [r.key, r.value]));
  const confirmed = JSON.parse(meta.get('xcheck_confirmed') ?? '[]') as Disagreement[];
  return {
    uses24h: (uses.results as unknown as UseRow[]).map(rowToUse),
    lastVia: Object.fromEntries((vias.results as { key: string; via: string | null }[]).filter((r) => r.via).map((r) => [r.key, r.via as string])),
    createdOffList: (created.results as unknown as UseRow[]).map(rowToUse),
    notable: (notable.results as unknown as (UseRow & { n: number })[]).map((r) => ({ ...rowToUse(r), count: r.n })),
    changes: changes.results as unknown as StoredChange[],
    changesTotal: (changesTotal.results[0] as { n: number }).n,
    multiplierChanges24h: (mult.results[0] as { n: number }).n,
    backlog: backlog.results as { key: string; waiting: number }[],
    sources: { checked_at: meta.get('xcheck_at') ?? null, disagree: confirmed.filter((d) => LISTED.get(d.mint)?.issuer === issuer) },
  };
}

export async function saveSummary(db: D1Database, s: SolIssuerSummary, builtAt: string): Promise<void> {
  await db.prepare('INSERT INTO sol_summary (issuer, json, built_at) VALUES (?, ?, ?) ON CONFLICT(issuer) DO UPDATE SET json = excluded.json, built_at = excluded.built_at').bind(s.issuer, JSON.stringify(s), builtAt).run();
}

export interface WatchedKey {
  key: string;
  issuer: Issuer;
  last_signature: string | null;
  since_slot: number | null;
  stuck_tries: number;
}

export async function keysToWatch(db: D1Database): Promise<WatchedKey[]> {
  return (await db.prepare('SELECT key, issuer, last_signature, since_slot, stuck_tries FROM sol_keys ORDER BY key').all<WatchedKey>()).results;
}

/** A key's uses from some of its new transactions, its cursor moved past them (null: kept), and how
 * many transactions still wait and for how many minutes the next one has not been served, in one batch. */
export async function saveUses(
  db: D1Database,
  key: string,
  issuer: Issuer,
  uses: readonly KeyUse[],
  cursor: string | null,
  seenAt: string,
  status: { backlog: number; stuckTries: number } = { backlog: 0, stuckTries: 0 },
): Promise<void> {
  const ix = new Map<string, number>();
  const rows = uses.map((u) => {
    const i = ix.get(u.signature) ?? 0;
    ix.set(u.signature, i + 1);
    return {
      signature: u.signature, key, ix: i, issuer, kind: u.kind, mint: u.mint ?? '', listed: u.listed ? 1 : 0, amount: u.amount, from_addr: u.from, from_owner: u.from_owner,
      to_addr: u.to, new_authority: u.new_authority, detail: u.detail, via: u.via, failed: u.failed ? 1 : 0, slot: u.slot, block_time: u.block_time, seen_at: seenAt,
    };
  });
  const cols = ['signature', 'key', 'ix', 'issuer', 'kind', 'mint', 'listed', 'amount', 'from_addr', 'from_owner', 'to_addr', 'new_authority', 'detail', 'via', 'failed', 'slot', 'block_time', 'seen_at'];
  await db.batch([
    ...jsonInsert(db, 'sol_uses', cols, rows, { orIgnore: true }),
    db
      .prepare('UPDATE sol_keys SET last_signature = COALESCE(?, last_signature), backlog = ?, stuck_tries = ?, updated_at = ? WHERE key = ?')
      .bind(cursor, status.backlog, status.stuckTries, seenAt, key),
  ]);
}

/** A key seen in the very first run with no transaction yet: read it from its first one, whenever. */
export async function watchFromStart(db: D1Database, key: string, now: string): Promise<void> {
  await db.prepare('UPDATE sol_keys SET since_slot = 0, updated_at = ? WHERE key = ?').bind(now, key).run();
}

/** Watches a key found in a use (a set_authority's new key) from the slot it gained the power. */
export async function addKey(db: D1Database, key: string, issuer: Issuer, power: string, sinceSlot: number, now: string): Promise<boolean> {
  return ((await insertKey(db, key, issuer, power, sinceSlot, now, true).run()).meta.changes ?? 0) > 0;
}
