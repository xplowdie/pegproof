/**
 * The public summary: one JSON document with what the comparison site shows for Coinbase's tokens,
 * built from the stored checks so the api reads one row instead of every check result. It restates
 * results; it computes no check of its own.
 */
import type { CheckName } from './all-checks.js';
import type { B20Use } from './uses.js';
import type { AllowanceResult, MintPathResult, MultiplierResult, MultiplierUpdate, RolesResult, SupplyResult } from './checks.js';

export const PUBLIC_SUMMARY_VERSION = 1;

const CHECK_NAMES: readonly CheckName[] = ['supply', 'mint_path', 'allowance', 'roles', 'multiplier', 'admin'];

export interface B20PublicMultiplierUpdate extends MultiplierUpdate {
  log_index: number | null;
  block_time: number | null;
}

/** One active minter's allowance at a finalized block: how much it can mint now (the supply manager's
 * estimatedAllowance, refill included) and its maximum per interval (allowance.ts). */
export interface B20AllowanceNow {
  caller: string;
  available: string;
  max: string;
  block: number;
  block_time: number;
}

export interface B20PublicToken {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  isin: string | null;
  aave: boolean;
  first_mint_date: string | null;
  listed_multiplier: string | null;
  total_supply: string | null;
  /** The oldest block among the token's six results; null while its history or a result is missing. */
  checks_as_of_block: number | null;
  supply: Pick<SupplyResult, 'status' | 'diff' | 'at_block'> | null;
  mint_path: MintPathResult | null;
  /** The token's MINT_ROLE holders. */
  minters: string[];
  allowance: AllowanceResult | null;
  /** The latest allowance reads, one per active minter sorted by caller; null before the first read.
   * A state read, not a check result: carried whether or not the token's checks are complete. Absent in a
   * summary built before this field existed, which the site serves until the next rebuild. */
  allowance_now?: B20AllowanceNow[] | null;
  multiplier: { current: string; pending: MultiplierResult['pending']; updates: B20PublicMultiplierUpdate[] } | null;
  admin_events: number;
}

/** A seizure or blocked burn on a token Coinbase made that its list does not name. */
export interface B20OffListTake {
  address: string;
  symbol: string;
  event: 'Seized' | 'BurnedBlocked';
  block: number;
  block_time: number;
  tx_hash: string;
  from: string;
  amount: string;
}

/** A take on any token Coinbase made; `listed`: whether its token was on Coinbase's list at the build. */
export interface B20Take extends B20OffListTake {
  listed: boolean;
}

export interface B20PublicSummary {
  version: typeof PUBLIC_SUMMARY_VERSION;
  built_at: string;
  list: { last_check_day: string | null; last_ok_at: string | null; tokens: number };
  tokens: B20PublicToken[];
  /** The takes on off-list tokens, which appear here and in `takes` only: never in `tokens`, never
   * counted. The subset of `takes` with `listed` false, kept until the site reads `takes`. */
  off_list_takes: B20OffListTake[];
  /** Every take on a token Coinbase made, oldest first, so a take stays when its token is listed. */
  takes: B20Take[];
  /** Coinbase's uses of its powers on its listed tokens, newest day first (core/uses.ts). Absent in a
   * summary built before this field existed. */
  uses?: B20Use[];
  /** The highest control log id read into `uses`: a newer one rebuilds the summary. */
  uses_through_id?: number | null;
}

export interface PublicSummaryInputs {
  tokens: {
    address: string;
    symbol: string;
    name: string;
    decimals: number;
    isin: string | null;
    aave: number;
    first_mint_date: string | null;
    listed_multiplier: string | null;
    backfilled_to: number;
    backfill_target: number;
  }[];
  /** `result` is null where the read gives `items` instead: the admin check, whose bodies list every manager
   * and policy log for each token (~290 KB each, 50 MB on 173 tokens, past D1's response limit) while the
   * summary needs only their count. */
  checks: { address: string; check_name: CheckName; as_of_block: number; result: string | null; items?: number | null }[];
  /** The latest stored totalSupply per token. */
  totalSupply: ReadonlyMap<string, string>;
  /** `address`: the token that emitted the log; one transaction can update several tokens. */
  multiplierLogs: { address: string; tx_hash: string; log_index: number; block_time: number; event: string }[];
  list: { last_check_day: string | null; last_ok_at: string | null; tokens: number } | null;
  builtAt: string;
  /** Tracked tokens that are off Coinbase's list. */
  offList?: ReadonlySet<string>;
  /** Coinbase's Seized and BurnedBlocked logs on the tokens it made, listed or not, oldest first, args as stored. */
  takes?: { address: string; symbol: string; event: string; block: number; block_time: number; tx_hash: string; args: string }[];
  /** The latest allowance reads per token address (b20_allowance_state). */
  allowanceNow?: ReadonlyMap<string, readonly B20AllowanceNow[]>;
  uses?: B20Use[];
  usesThroughId?: number | null;
}

/** One statement: the summary and the cursor, so freshness never waits for a rebuild. */
export const PUBLIC_SUMMARY_READ_SQL = `SELECT (SELECT json FROM b20_public_summary WHERE id = 1) AS json,
       (SELECT last_block FROM b20_cursor WHERE id = 1) AS last_block,
       (SELECT updated_at FROM b20_cursor WHERE id = 1) AS cursor_updated_at`;

export interface PublicSummaryReadRow {
  json: string | null;
  last_block: number | null;
  cursor_updated_at: string | null;
}

/** The log names an update's kind can come from, in the order they are tried. */
function eventsOf(kind: MultiplierUpdate['kind']): string[] {
  if (kind === 'cancelled') return ['UIMultiplierUpdateCancelled'];
  if (kind === 'scheduled') return ['UIMultiplierUpdated'];
  return ['UIMultiplierUpdated', 'MultiplierUpdated'];
}

/** Gives each of a token's updates the log index and block time of its log, matched by the token,
 * transaction and event, each log used once in log order. Updates come newest first, so they are
 * matched oldest first. */
function withLogTimes(token: string, updates: readonly MultiplierUpdate[], logs: PublicSummaryInputs['multiplierLogs']): B20PublicMultiplierUpdate[] {
  const queues = new Map<string, PublicSummaryInputs['multiplierLogs']>();
  for (const l of [...logs].filter((x) => x.address.toLowerCase() === token.toLowerCase()).sort((a, b) => a.log_index - b.log_index)) {
    const key = `${l.tx_hash}|${l.event}`;
    if (!queues.has(key)) queues.set(key, []);
    queues.get(key)!.push(l);
  }
  const out = new Array<B20PublicMultiplierUpdate>(updates.length);
  for (let i = updates.length - 1; i >= 0; i--) {
    const u = updates[i]!;
    const log = eventsOf(u.kind)
      .map((e) => queues.get(`${u.tx_hash}|${e}`))
      .find((q) => q && q.length > 0)
      ?.shift();
    out[i] = { ...u, log_index: log?.log_index ?? null, block_time: log?.block_time ?? null };
  }
  return out;
}

function allowanceNowOf(reads: readonly B20AllowanceNow[] | undefined): B20AllowanceNow[] | null {
  return reads && reads.length > 0 ? [...reads].sort((a, b) => (a.caller < b.caller ? -1 : a.caller > b.caller ? 1 : 0)) : null;
}

export function buildPublicSummary(i: PublicSummaryInputs): B20PublicSummary {
  const byToken = new Map<string, Map<CheckName, { as_of_block: number; result: string | null; items: number | null }>>();
  for (const c of i.checks) {
    if (!byToken.has(c.address)) byToken.set(c.address, new Map());
    byToken.get(c.address)!.set(c.check_name, { as_of_block: c.as_of_block, result: c.result, items: c.items ?? null });
  }

  const offList = i.offList ?? new Set<string>();
  const tokens = i.tokens.filter((t) => !offList.has(t.address)).map((t): B20PublicToken => {
    const base = {
      address: t.address,
      symbol: t.symbol,
      name: t.name,
      decimals: t.decimals,
      isin: t.isin,
      aave: t.aave === 1,
      first_mint_date: t.first_mint_date,
      listed_multiplier: t.listed_multiplier,
      total_supply: i.totalSupply.get(t.address) ?? null,
      allowance_now: allowanceNowOf(i.allowanceNow?.get(t.address)),
    };
    const rows = byToken.get(t.address);
    const complete = t.backfilled_to >= t.backfill_target && rows !== undefined && CHECK_NAMES.every((n) => rows.has(n));
    if (!complete) {
      return { ...base, checks_as_of_block: null, supply: null, mint_path: null, minters: [], allowance: null, multiplier: null, admin_events: 0 };
    }
    const r = <T>(n: CheckName) => JSON.parse(rows.get(n)!.result!) as T;
    const admin = rows.get('admin')!;
    const supply = r<SupplyResult>('supply');
    const roles = r<{ token: RolesResult }>('roles');
    const multiplier = r<MultiplierResult>('multiplier');
    return {
      ...base,
      checks_as_of_block: Math.min(...CHECK_NAMES.map((n) => rows.get(n)!.as_of_block)),
      supply: { status: supply.status, diff: supply.diff, at_block: supply.at_block },
      mint_path: r<MintPathResult>('mint_path'),
      minters: roles.token.holders.MINT_ROLE ?? [],
      allowance: r<AllowanceResult>('allowance'),
      multiplier: { current: multiplier.current, pending: multiplier.pending, updates: withLogTimes(base.address, multiplier.updates, i.multiplierLogs) },
      admin_events: admin.items ?? (JSON.parse(admin.result!) as unknown[]).length,
    };
  });

  const takes = (i.takes ?? [])
    .filter((t) => t.event === 'Seized' || t.event === 'BurnedBlocked')
    .map((t): B20Take => {
      const a = JSON.parse(t.args) as { from?: string; amount?: string };
      return { address: t.address, symbol: t.symbol, event: t.event as B20OffListTake['event'], block: t.block, block_time: t.block_time, tx_hash: t.tx_hash, from: String(a.from ?? '').toLowerCase(), amount: String(a.amount ?? ''), listed: !offList.has(t.address) };
    });

  return {
    version: PUBLIC_SUMMARY_VERSION,
    built_at: i.builtAt,
    list: i.list ?? { last_check_day: null, last_ok_at: null, tokens: 0 },
    tokens: tokens.sort((a, b) => a.symbol.localeCompare(b.symbol)),
    off_list_takes: takes.filter((t) => !t.listed).map(({ listed: _listed, ...t }) => t),
    takes,
    uses: i.uses ?? [],
    uses_through_id: i.usesThroughId ?? null,
  };
}
