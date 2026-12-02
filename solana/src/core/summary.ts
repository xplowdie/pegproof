/**
 * One JSON document per issuer, rebuilt by the Worker after each read or new use, so the site reads
 * one row instead of 2,004 states. It restates stored facts; it computes no verdict. Pure.
 */
import type { Disagreement } from './crosscheck.js';
import type { PowerChange } from './diff.js';
import { POWER_FIELD, WATCHED_POWERS, type Issuer, type KeyUse, type ListedMint, type MintPowers, type Power, type UseKind } from './types.js';

export const SOL_SUMMARY_VERSION = 2;

/** One distinct holder of a power (null = none set) and on how many of the issuer's tokens. */
export interface SolKeyRow {
  power: Power;
  key: string | null;
  tokens: number;
  /** The tokens' symbols when there are 5 or fewer, else empty. */
  symbols: string[];
  /** How the key acted in its last seen use; null when not seen acting. */
  via: string | null;
  /** Whether this key's transactions are read every minute (it holds a mint, freeze, pause or delegate
   * power over one of the issuer's tokens); an unwatched key's `via` is unknown, not idle. */
  watched: boolean;
}

export interface StoredChange extends PowerChange {
  symbol: string;
  slot: number;
  seen_at: string;
}

/** Uses of the last 24 hours with the same key, kind, source owner and listing, counted. */
export interface UseGroup {
  key: string;
  kind: UseKind;
  from_owner: string | null;
  count: number;
  newest: number | null;
  newest_signature: string;
  listed: boolean;
}

/** One transaction's freezes, thaws, pauses, resumes or authority changes by a watched key: the first
 * of them, how many there were, and the token's symbol when the mint is listed. */
export interface NotableUse extends KeyUse {
  count: number;
  symbol: string | null;
}

export interface SolIssuerSummary {
  version: 2;
  issuer: Issuer;
  list_date: string;
  read_at: string;
  slot: number;
  tokens: number;
  by_program: Record<string, number>;
  missing: string[];
  keys: SolKeyRow[];
  paused: string[];
  with_supply: number;
  hook_programs: string[];
  multiplier_changes_24h: number;
  use_groups: UseGroup[];
  /** How many groups there were before keeping the newest 20. */
  use_groups_total: number;
  created_off_list: KeyUse[];
  /** The newest 10 transactions with freezes, thaws, pauses, resumes or authority changes, of any date
   * (the 24-hour groups drop them after a day). */
  notable: NotableUse[];
  changes: StoredChange[];
  /** All key changes, missing and back, of which `changes` are the newest 20. */
  changes_total: number;
  /** Watched keys with transactions still waiting to be read. */
  backlog: { key: string; waiting: number }[];
  sources: { checked_at: string | null; disagree: Disagreement[] };
}

export interface SummaryRecent {
  uses24h: KeyUse[];
  lastVia: Record<string, string>;
  createdOffList: KeyUse[];
  notable: (KeyUse & { count: number })[];
  changes: StoredChange[];
  changesTotal: number;
  multiplierChanges24h: number;
  backlog: { key: string; waiting: number }[];
  sources: SolIssuerSummary['sources'];
}

const MAX_GROUPS = 20;
const MAX_CHANGES = 20;
const SYMBOLS_UP_TO = 5;

export function buildIssuerSummary(issuer: Issuer, listed: readonly ListedMint[], states: readonly MintPowers[], recent: SummaryRecent, meta: { listDate: string; readAt: string; slot: number }): SolIssuerSummary {
  const mine = listed.filter((m) => m.issuer === issuer);
  const symbolOf = new Map(mine.map((m) => [m.mint, m.symbol]));
  const byMint = new Map(states.map((s) => [s.mint, s]));
  const byProgram: Record<string, number> = {};
  const present: { symbol: string; s: MintPowers }[] = [];
  const missing: string[] = [];
  for (const m of mine) {
    const s = byMint.get(m.mint);
    const program = s?.program ?? 'unread';
    byProgram[program] = (byProgram[program] ?? 0) + 1;
    if (s?.program === 'missing') missing.push(m.symbol);
    else if (s) present.push({ symbol: m.symbol, s });
  }

  const watchedKeys = new Set<string>();
  for (const { s } of present) for (const p of WATCHED_POWERS) if (typeof s[POWER_FIELD[p]] === 'string') watchedKeys.add(s[POWER_FIELD[p]] as string);
  const keys: SolKeyRow[] = [];
  for (const power of Object.keys(POWER_FIELD) as Power[]) {
    const groups = new Map<string | null, string[]>();
    for (const { symbol, s } of present) {
      const k = (s[POWER_FIELD[power]] as string | null) ?? null;
      const syms = groups.get(k);
      if (syms) syms.push(symbol);
      else groups.set(k, [symbol]);
    }
    const rows = [...groups].map(([key, syms]) => ({ power, key, tokens: syms.length, symbols: syms.length <= SYMBOLS_UP_TO ? syms : [], via: key ? (recent.lastVia[key] ?? null) : null, watched: key !== null && watchedKeys.has(key) }));
    rows.sort((a, b) => b.tokens - a.tokens || (a.key === null ? 1 : b.key === null ? -1 : a.key.localeCompare(b.key)));
    keys.push(...rows);
  }

  const groups = new Map<string, UseGroup>();
  for (const u of recent.uses24h) {
    if (u.failed || u.kind === 'create_mint') continue;
    const id = [u.key, u.kind, u.from_owner ?? '', u.listed].join(' ');
    const g = groups.get(id);
    if (!g) groups.set(id, { key: u.key, kind: u.kind, from_owner: u.from_owner, count: 1, newest: u.block_time, newest_signature: u.signature, listed: u.listed });
    else {
      g.count++;
      if ((u.block_time ?? 0) > (g.newest ?? 0)) {
        g.newest = u.block_time;
        g.newest_signature = u.signature;
      }
    }
  }

  return {
    version: SOL_SUMMARY_VERSION,
    issuer,
    list_date: meta.listDate,
    read_at: meta.readAt,
    slot: meta.slot,
    tokens: mine.length,
    by_program: byProgram,
    missing,
    keys,
    paused: present.filter(({ s }) => s.paused === true).map(({ symbol }) => symbol),
    with_supply: present.filter(({ s }) => s.supply !== null && BigInt(s.supply) > 0n).length,
    hook_programs: [...new Set(present.map(({ s }) => s.transfer_hook_program).filter((x): x is string => !!x))].sort(),
    multiplier_changes_24h: recent.multiplierChanges24h,
    use_groups: [...groups.values()].sort((a, b) => (b.newest ?? 0) - (a.newest ?? 0)).slice(0, MAX_GROUPS),
    use_groups_total: groups.size,
    created_off_list: recent.createdOffList,
    notable: recent.notable.map((u) => ({ ...u, symbol: (u.mint && symbolOf.get(u.mint)) ?? null })),
    changes: [...recent.changes].sort((a, b) => b.slot - a.slot).slice(0, MAX_CHANGES),
    changes_total: Math.max(recent.changesTotal, recent.changes.length),
    backlog: recent.backlog,
    sources: recent.sources,
  };
}
