/**
 * The only file that names SOL_DB: the Solana reader's issuer summaries and one mint's record. Off
 * unless SOLANA_PUBLIC is "1" and the binding exists; off reads nothing. Read-only.
 */
import { effectiveMultiplier } from '../../solana/src/core/mint.js';
import { rowToUse, USE_COLUMNS, type UseRow } from '../../solana/src/core/rows.js';
import { SOL_SUMMARY_VERSION, type SolIssuerSummary, type StoredChange } from '../../solana/src/core/summary.js';
import type { Issuer, KeyUse, MintPowers } from '../../solana/src/core/types.js';
import type { Env } from './env.js';

export function solanaEnabled(env: Env): boolean {
  return env.SOLANA_PUBLIC === '1' && !!env.SOL_DB;
}

const parse = (json: string | undefined): SolIssuerSummary | null => {
  if (!json) return null;
  const s = JSON.parse(json) as SolIssuerSummary;
  return s.version === SOL_SUMMARY_VERSION ? s : null;
};

/** One issuer's summary, in one statement; null when off, absent, of another version, or unreadable:
 * a Solana failure leaves the issuer page as it is without Solana. */
export async function readSolSummary(env: Env, issuer: Issuer): Promise<SolIssuerSummary | null> {
  if (!solanaEnabled(env)) return null;
  try {
    const row = await env.SOL_DB!.prepare('SELECT json FROM sol_summary WHERE issuer = ?').bind(issuer).first<{ json: string }>();
    return parse(row?.json);
  } catch (e) {
    console.error(`sol-read: summary for ${issuer} not readable: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

export async function readSolSummaries(env: Env): Promise<Record<Issuer, SolIssuerSummary | null>> {
  const rows = (await env.SOL_DB!.prepare('SELECT issuer, json FROM sol_summary').all<{ issuer: string; json: string }>()).results;
  const by = new Map(rows.map((r) => [r.issuer, r.json]));
  return { xstocks: parse(by.get('xstocks')), ondo: parse(by.get('ondo')) };
}

export interface SolMintView {
  mint: string;
  issuer: string;
  symbol: string;
  /** The last read of every listed mint (this one included). */
  last_read_at: string | null;
  last_read_slot: number | null;
  /** The read where this mint's stored state (powers or multiplier) last changed. */
  state_since: string;
  state_since_slot: number;
  supply: string | null;
  multiplier_now: string | null;
  state: MintPowers;
  uses: KeyUse[];
  changes: StoredChange[];
}

/** One listed mint: its last read, the multiplier in force now, its last 50 uses and changes. A mint
 * with no stored state costs one primary-key read and answers null. */
export async function readSolMint(env: Env, mint: string, now: Date): Promise<SolMintView | null> {
  const db = env.SOL_DB!;
  const s = await db.prepare('SELECT issuer, symbol, powers_json, slot, read_at FROM sol_state WHERE mint = ?').bind(mint).first<{ issuer: string; symbol: string; powers_json: string; slot: number; read_at: string }>();
  if (!s) return null;
  const [supply, uses, changes, meta] = await db.batch([
    db.prepare('SELECT supply FROM sol_supply WHERE mint = ?').bind(mint),
    db.prepare(`SELECT ${USE_COLUMNS} FROM sol_uses WHERE mint = ? ORDER BY slot DESC, ix LIMIT 50`).bind(mint),
    db.prepare('SELECT mint, kind, field, old, new, symbol, slot, seen_at FROM sol_changes WHERE mint = ? ORDER BY id DESC LIMIT 50').bind(mint),
    db.prepare("SELECT key, value FROM sol_meta WHERE key IN ('last_read_at', 'last_read_slot')"),
  ]);
  const powers = { ...(JSON.parse(s.powers_json) as MintPowers), supply: (supply.results[0] as { supply: string | null } | undefined)?.supply ?? null };
  const m = new Map((meta.results as { key: string; value: string }[]).map((r) => [r.key, r.value]));
  return {
    mint,
    issuer: s.issuer,
    symbol: s.symbol,
    last_read_at: m.get('last_read_at') ?? null,
    last_read_slot: m.has('last_read_slot') ? Number(m.get('last_read_slot')) : null,
    state_since: s.read_at,
    state_since_slot: s.slot,
    supply: powers.supply,
    multiplier_now: effectiveMultiplier(powers, now.getTime() / 1000),
    state: powers,
    uses: (uses.results as unknown as UseRow[]).map(rowToUse),
    changes: changes.results as unknown as StoredChange[],
  };
}

export interface SolStockMint {
  mint: string;
  /** null: no stored read of this mint yet. */
  state: MintPowers | null;
  supply: string | null;
  multiplier_now: string | null;
  /** The newest use of a watched key on this mint that did not fail; null for none. */
  newest_use: KeyUse | null;
}

export interface SolStockView {
  /** The last read of every listed mint (the issuer summaries' read time). */
  read_at: string | null;
  /** How each key acts, from the issuer summaries' key rows: 'direct', 'squads', 'program:…', null when
   * not seen acting, 'not watched' for a key whose transactions are not read. */
  via: Record<string, string | null>;
  mints: SolStockMint[];
}

/** A stock's Solana mints for its page, in one batch: the two issuer summaries (how each key acts), the
 * mints' states and supplies, and each mint's newest use (sol_uses_mint). Null when the database fails,
 * so the page keeps the list's facts and says the reading is not available. The caller checks
 * solanaEnabled and passes at least one mint. */
export async function readSolStock(env: Env, mints: readonly string[], now: Date): Promise<SolStockView | null> {
  const db = env.SOL_DB!;
  const marks = mints.map(() => '?').join(', ');
  try {
    const [summaries, states, supplies, ...uses] = await db.batch([
      db.prepare('SELECT issuer, json FROM sol_summary'),
      db.prepare(`SELECT mint, powers_json FROM sol_state WHERE mint IN (${marks})`).bind(...mints),
      db.prepare(`SELECT mint, supply FROM sol_supply WHERE mint IN (${marks})`).bind(...mints),
      ...mints.map((m) => db.prepare(`SELECT ${USE_COLUMNS} FROM sol_uses WHERE mint = ? AND failed = 0 ORDER BY slot DESC, ix LIMIT 1`).bind(m)),
    ]);
    const via: Record<string, string | null> = {};
    let read_at: string | null = null;
    for (const r of summaries!.results as { json: string }[]) {
      const s = parse(r.json);
      if (!s) continue;
      if (!read_at || s.read_at > read_at) read_at = s.read_at;
      for (const k of s.keys) if (k.key) via[k.key] = k.watched ? k.via : 'not watched';
    }
    const powers = new Map((states!.results as { mint: string; powers_json: string }[]).map((r) => [r.mint, JSON.parse(r.powers_json) as MintPowers]));
    const supply = new Map((supplies!.results as { mint: string; supply: string | null }[]).map((r) => [r.mint, r.supply]));
    return {
      read_at,
      via,
      mints: mints.map((mint, i) => {
        const state = powers.get(mint) ?? null;
        const row = uses[i]!.results[0] as unknown as UseRow | undefined;
        return {
          mint,
          state,
          supply: supply.get(mint) ?? null,
          multiplier_now: state ? effectiveMultiplier(state, now.getTime() / 1000) : null,
          newest_use: row ? rowToUse(row) : null,
        };
      }),
    };
  } catch (e) {
    console.error(`sol-read: stock mints not readable: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}
