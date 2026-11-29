/**
 * Coinbase's five pills from the B20 public summary (Plan 1), read only when B20_PUBLIC is on. Off,
 * or with no summary, every pill is grey: no Coinbase address or figure leaves this module. Token
 * list and Issuer actions stay grey at launch (spec, "my calls").
 */
import { multiplierVerdict, type MultiplierEvent } from '../../../registry/src/multiplier-verdict.js';
import { stockKey } from '../../../registry/src/stock-key.js';
import type { CorporateActionsFile } from '../../../registry/src/corporate-actions.js';
import type { B20View } from '../b20-read.js';
import { COINBASE_LIST_URL } from '../../../b20/src/config.js';
import type { LookupMatch } from '../lookup.js';
import { PILL_NAMES, type IssuerId, type PillName } from '../pill-types.js';
import { greyPill, rollUp, type Pill, type PillAsOf, type PillEvaluator, type PillItem } from '../pills.js';
import { formatUtc } from '../render/layout.js';
import { changeItem, MONITOR_BEHIND_MS, MULTIPLIER_BASIS, RULE_NOT_APPLIED } from './multiplier.js';

export const BASE_CHAIN_ID = 8453;

const BASIS: Record<PillName, string> = {
  supply: 'totalSupply() against every mint minus every burn since the first block',
  minters: "the supply manager's Created event in the same transaction as each mint",
  multiplier: MULTIPLIER_BASIS,
  token_list: "Coinbase's published token list",
  issuer_actions: 'public notices by the issuer',
};

type Pills = Record<PillName, Pill>;

/** All five grey, dated by the facts' read day when there is one. */
export function placeholderPills(issuer: IssuerId, factsDay: string | null): Pills {
  const asOf: PillAsOf = factsDay ? { kind: 'facts', day: factsDay } : null;
  const note = issuer === 'coinbase' ? 'not checked yet: published with the first B20 report' : 'not checked yet';
  return Object.fromEntries(PILL_NAMES.map((n) => [n, greyPill(n, note, asOf)])) as Pills;
}

export const underlyingOf = (symbol: string) => symbol.replace(/c$/, '');
/** The stock a Coinbase token belongs to: its symbol without Coinbase's "c", as a stock key. */
export const coinbaseStockKey = (symbol: string) => stockKey(underlyingOf(symbol));

function tokenPill(name: PillName, items: PillItem[], asOf: PillAsOf, checked: boolean): Pill {
  const base: Pill = { name, state: checked ? 'green' : 'grey', red: 0, open: 0, checked: checked ? 1 : 0, total: 1, basis: BASIS[name], items: [], asOf, note: null };
  return rollUp(name, [base], BASIS[name], asOf, items);
}

export function coinbasePills(view: B20View | null, file: CorporateActionsFile, multEnabled: boolean, now: Date): ReturnType<PillEvaluator> {
  const empty = { issuer: placeholderPills('coinbase', null), tokens: new Map<string, Pills>() };
  if (view === null || view.summary === null) return empty;
  const asOf: PillAsOf = view.lastBlock !== null && view.cursorTime ? { kind: 'cursor', block: view.lastBlock, time: view.cursorTime } : null;
  const behind = view.cursorTime !== null && now.getTime() - Date.parse(view.cursorTime) > MONITOR_BEHIND_MS;
  const note = behind ? `monitor behind since ${formatUtc(view.cursorTime!)}` : null;
  const nowSec = Math.floor(now.getTime() / 1000);

  const tokens = new Map<string, Pills>();
  for (const t of view.summary.tokens) {
    const a = t.address.toLowerCase();
    const checked = t.checks_as_of_block !== null;
    const supplyItems: PillItem[] =
      t.supply && t.supply.status === 'mismatch'
        ? [{ token: a, symbol: t.symbol, state: 'red', text: `totalSupply() differs from mints minus burns by ${t.supply.diff} (raw units)`, txs: [], since: null, actions: [], source: null }]
        : [];
    const mintItems: PillItem[] =
      t.mint_path && t.mint_path.without_created.length > 0
        ? [{ token: a, symbol: t.symbol, state: 'red', text: `${t.mint_path.without_created.length} mint(s) without the supply manager's Created`, txs: t.mint_path.without_created.map((m) => m.tx_hash), since: null, actions: [], source: null }]
        : [];

    let multiplier: Pill;
    const updates = t.multiplier?.updates ?? [];
    if (!multEnabled) multiplier = greyPill('multiplier', 'not checked yet', asOf);
    else if (!checked || updates.some((u) => u.block_time === null || u.log_index === null)) multiplier = tokenPill('multiplier', [], asOf, false);
    else {
      const events: MultiplierEvent[] = updates.map((u) => ({
        chain_id: BASE_CHAIN_ID,
        token: a,
        underlying: underlyingOf(t.symbol),
        block: u.block,
        block_time: u.block_time!,
        tx_hash: u.tx_hash,
        log_index: u.log_index!,
        kind: u.kind,
        old: u.old,
        new: u.new ?? u.old ?? '0',
        effective_at: u.effective_at ?? u.block_time!,
      }));
      try {
        const v = multiplierVerdict(events, file, nowSec)[0];
        const items = (v?.changes ?? []).map((c) => changeItem(c, t.symbol)).filter((i): i is PillItem => i !== null);
        multiplier = tokenPill('multiplier', items, asOf, true);
      } catch (e) {
        console.warn(`multiplier rule (${t.symbol}): ${(e as Error).message}`);
        multiplier = greyPill('multiplier', RULE_NOT_APPLIED, asOf);
      }
    }

    tokens.set(a, {
      supply: tokenPill('supply', supplyItems, asOf, checked),
      minters: tokenPill('minters', mintItems, asOf, checked),
      multiplier,
      token_list: greyPill('token_list', 'not shown before launch', asOf),
      issuer_actions: greyPill('issuer_actions', 'not checked yet', asOf),
    });
  }
  const all = [...tokens.values()];
  const roll = (n: PillName): Pill => ({ ...rollUp(n, all.map((p) => p[n]), BASIS[n], asOf), note });
  return {
    issuer: {
      supply: roll('supply'),
      minters: roll('minters'),
      multiplier: multEnabled ? roll('multiplier') : { ...greyPill('multiplier', 'not checked yet', asOf), total: all.length },
      token_list: { ...greyPill('token_list', 'not shown before launch', asOf), total: all.length },
      issuer_actions: { ...greyPill('issuer_actions', 'not checked yet', asOf), total: all.length },
    },
    tokens,
  };
}

/** The address's Coinbase token as a lookup match (chain 8453, on Coinbase's published list), passed
 * as `extra` to lookupAddress; none when off or not listed. */
export function coinbaseLookupMatches(view: B20View | null, address: string): LookupMatch[] {
  if (view === null || view.summary === null) return [];
  const lower = address.toLowerCase();
  return view.summary.tokens
    .filter((t) => t.address.toLowerCase() === lower)
    .map((t) => ({
      issuer: 'coinbase' as const,
      issuer_name: 'Coinbase',
      chain_id: BASE_CHAIN_ID,
      symbol: t.symbol,
      name: t.name,
      status: 'issuer_list' as const,
      basis: 'published-list' as const,
      list: { source: COINBASE_LIST_URL, as_of: view.summary!.list.last_check_day ?? view.summary!.built_at.slice(0, 10) },
      underlying: underlyingOf(t.symbol),
      page: null,
    }));
}
