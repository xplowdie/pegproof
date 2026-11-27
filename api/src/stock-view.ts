/**
 * The top of a stock's page as data: one card per issuer that lists the stock (Robinhood first,
 * then the home page's order), the five control questions with each issuer's short answer, and the
 * catalogued look-alikes. Pure: everything comes from the comparison the page already read and the
 * compiled lists. Coinbase appears only when the caller added its token (`withCoinbase`, B20 switch).
 */
import { controlRows, pillsForToken, type Comparison } from './comparison.js';
import { QUESTIONS, type QuestionId } from './control.js';
import { BSTOCKS_FOUND_READ_ON, ISSUER_LISTS_AS_OF } from './issuer-lists.gen.js';
import { ISSUER_NAMES } from './lookup.js';
import type { IssuerId, PillName } from './pill-types.js';
import type { Pill, PillAsOf, PillState } from './pills.js';
import type { Slice } from './render/control.js';
import { lookAlikesOf } from './render/stock-page.js';
import type { Stock, StockToken } from './stocks.js';

export interface StockCard {
  issuer: IssuerId;
  name: string;
  symbol: string;
  /** Every chain the issuer's tokens are on, ascending. */
  chain_ids: number[];
  /** Lowercase, one per token. */
  addresses: string[];
  /** The Supply pill's state; grey for an issuer pegproof only reads the list of. */
  state: PillState;
  /** The supply state in words, without its glyph (the page draws it). */
  line: string;
  /** The block and time the supply check read, when it read the chain. */
  stamp: { block: number; time: string } | null;
  /** Where the addresses come from; null for Robinhood's own registry. */
  source: string | null;
  primary: boolean;
  /** The token's five checks (the comparison's pills); null when the comparison has none for it. */
  pills: Record<PillName, Pill> | null;
}

export interface StockView {
  key: string;
  ticker: string;
  name: string;
  isin: string | null;
  issuers: number;
  chains: number;
  cards: StockCard[];
  grid: { question: QuestionId; label: string; cells: { issuer: IssuerId; slice: Slice | null }[] }[];
  /** True while the B20 switch is off: pegproof does not say whether Coinbase lists the stock. */
  coinbaseNote: boolean;
  lookAlikes: { address: string; name: string; of: string }[];
}

/** The questions in two or three words, for the stock page's grid. */
export const QUESTION_SHORT: Record<QuestionId, string> = {
  create: 'Create tokens',
  change: 'Change the contract',
  freeze: 'Freeze or take',
  multiplier: 'Set the multiplier',
  supply: 'Supply = history',
};

/** Supply is the hourly full-history check (a pass waits 55 minutes after the last), so a check
 * is behind only once one has been missed. */
export const SUPPLY_BEHIND_MS = 2 * 3_600_000;

function age(asOf: Exclude<PillAsOf, null>, now: Date): string {
  if (asOf.kind !== 'cursor') return `checked ${asOf.day}`;
  const ms = now.getTime() - Date.parse(asOf.time);
  if (ms > SUPPLY_BEHIND_MS) return 'monitor behind';
  const min = Math.floor(ms / 60_000);
  return min < 1 ? 'just now' : `${min} min ago`;
}

function stateLine(state: PillState, red: number, asOf: PillAsOf, now: Date): string {
  if (state === 'green') return asOf === null ? 'Supply checked' : `Supply checked, ${age(asOf, now)}`;
  if (state === 'red') return `${red} exception${red === 1 ? '' : 's'}`;
  if (state === 'open') return 'Open question';
  return 'Not checked yet';
}

function sourceOf(issuer: IssuerId, c: Comparison, token?: StockToken): string | null {
  if (issuer === 'robinhood') return null;
  if (token?.basis === 'found-on-chain') return `Found on chain, not on an issuer list; read ${BSTOCKS_FOUND_READ_ON}`;
  if (issuer === 'coinbase') return `Coinbase's list, read ${c.b20?.summary?.list.last_check_day ?? 'not yet'}`;
  const day = issuer in ISSUER_LISTS_AS_OF ? ISSUER_LISTS_AS_OF[issuer as keyof typeof ISSUER_LISTS_AS_OF] : null;
  return `${ISSUER_NAMES[issuer]}'s published list${day ? `, copied ${day}` : ''}`;
}

export function stockView(stock: Stock, cmp: Comparison, now: Date): StockView {
  const pills = pillsForToken(cmp);
  const rows = controlRows(cmp);
  const homeOrder = rows.map((r) => r.id);
  // An issuer that publishes no addresses (bStocks) has no card: its tokens carry no address.
  const byIssuer = new Map<IssuerId, StockToken[]>();
  for (const t of stock.tokens) if (t.address) byIssuer.set(t.issuer, [...(byIssuer.get(t.issuer) ?? []), t]);
  const order = (['robinhood', ...homeOrder.filter((id) => id !== 'robinhood')] as IssuerId[]).filter((id) => byIssuer.has(id));

  const cards: StockCard[] = order.map((issuer) => {
    const tokens = byIssuer.get(issuer)!;
    const strip = pills(tokens[0]!);
    const supply = strip?.supply ?? null;
    const state: PillState = supply?.state ?? 'grey';
    return {
      issuer,
      name: ISSUER_NAMES[issuer],
      symbol: tokens[0]!.symbol,
      chain_ids: [...new Set(tokens.flatMap((t) => t.chain_ids))].sort((a, b) => a - b),
      addresses: tokens.map((t) => t.address!.toLowerCase()),
      state,
      line: stateLine(state, supply?.red ?? 0, supply?.asOf ?? null, now),
      stamp: supply?.asOf?.kind === 'cursor' ? { block: supply.asOf.block, time: supply.asOf.time } : null,
      source: sourceOf(issuer, cmp, tokens[0]),
      primary: issuer === 'robinhood',
      pills: strip,
    };
  });

  const slicesOf = new Map(rows.map((r) => [r.id, r.slices]));
  const grid = QUESTIONS.map((q) => ({
    question: q.id,
    label: QUESTION_SHORT[q.id],
    cells: cards.map((c) => ({ issuer: c.issuer, slice: slicesOf.get(c.issuer)?.find((s) => s.question === q.id) ?? null })),
  }));

  return {
    key: stock.key,
    ticker: stock.ticker,
    name: stock.name,
    isin: stock.isin,
    issuers: cards.length,
    chains: new Set(cards.flatMap((c) => c.chain_ids)).size,
    cards,
    grid,
    coinbaseNote: !cmp.b20?.summary,
    lookAlikes: lookAlikesOf(stock),
  };
}
