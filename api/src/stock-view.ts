/**
 * The top of a stock's page as data: one card per issuer that lists the stock (Robinhood first,
 * then the home page's order), the five control questions with each issuer's short answer, and the
 * catalogued look-alikes. Pure: everything comes from the comparison the page already read and the
 * compiled lists. Coinbase appears only when the caller added its token (`withCoinbase`, B20 switch).
 */
import { controlRows, pillsForToken, type Comparison } from './comparison.js';
import type { StockSolana } from './render/stock-solana.js';
import { QUESTIONS, type Mark, type QuestionId } from './control.js';
import { ISSUER_FACTS } from './curated.gen.js';
import { holderGroups, holderLine } from './holders.js';
import type { Tile } from './render/control-tiles.js';
import type { B20PublicToken } from '../../b20/src/core/public-summary.js';
import { BSTOCKS_FOUND_READ_ON, ISSUER_LISTS_AS_OF } from './issuer-lists.gen.js';
import { ISSUER_NAMES } from './lookup.js';
import type { IssuerId, PillName } from './pill-types.js';
import type { Pill, PillAsOf, PillState } from './pills.js';
import type { Slice } from './render/control.js';
import { possessive } from './render/layout.js';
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
  /** The five control tiles: the issuer's four design answers, then this token's supply. */
  tiles: Tile[];
  /** Who holds the issuer's keys, in one line (holders.ts). */
  holders: string;
}

export interface StockView {
  key: string;
  ticker: string;
  name: string;
  isin: string | null;
  issuers: number;
  chains: number;
  cards: StockCard[];
  /** True while the B20 switch is off: pegproof does not say whether Coinbase lists the stock. */
  coinbaseNote: boolean;
  lookAlikes: { address: string; name: string; of: string }[];
  /** The B20 entry of the Coinbase version's first address; null while B20 is off or without one. */
  coinbaseToken: B20PublicToken | null;
  /** The stock's Solana tokens, set by the route (solanaForStock); absent or null when Solana is off or
   * the stock has none. */
  solana?: StockSolana | null;
}

const STATE_MARK: Record<PillState, Mark> = { green: 'green', red: 'red', open: 'open', grey: 'grey' };

/** A version's five tiles: the issuer's design answers (grey, not read yet, when it has none), then
 * this token's supply in the words of its card. */
/** The one-line summary of who holds an issuer's keys (stock rows, /compare), from its compiled facts. */
export function holderLineOf(id: IssuerId): string {
  const facts = ISSUER_FACTS.find((f) => f.issuer === id);
  return facts ? holderLine(holderGroups(facts)) : 'Holders not read yet.';
}

export function versionTiles(slices: readonly Slice[] | null, state: PillState, line: string): Tile[] {
  const design = QUESTIONS.filter((q) => q.id !== 'supply').map((q): Tile => {
    const s = slices?.find((x) => x.question === q.id);
    return s ? { question: q.id, mark: s.mark, summary: s.summary, short: s.short } : { question: q.id, mark: 'grey', summary: 'Not read yet.', short: 'Not read yet' };
  });
  return [...design, { question: 'supply', mark: STATE_MARK[state], summary: line, short: line }];
}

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
  return `${possessive(ISSUER_NAMES[issuer])} published list${day ? `, copied ${day}` : ''}`;
}

export function stockView(stock: Stock, cmp: Comparison, now: Date): StockView {
  const pills = pillsForToken(cmp);
  const rows = controlRows(cmp);
  const homeOrder = rows.map((r) => r.id);
  // An issuer that publishes no addresses (bStocks) has no card: its tokens carry no address.
  const byIssuer = new Map<IssuerId, StockToken[]>();
  for (const t of stock.tokens) if (t.address) byIssuer.set(t.issuer, [...(byIssuer.get(t.issuer) ?? []), t]);
  const order = (['robinhood', ...homeOrder.filter((id) => id !== 'robinhood')] as IssuerId[]).filter((id) => byIssuer.has(id));

  const slicesOf = new Map(rows.map((r) => [r.id, r.slices]));
  const cards: StockCard[] = order.map((issuer) => {
    const tokens = byIssuer.get(issuer)!;
    const strip = pills(tokens[0]!);
    const supply = strip?.supply ?? null;
    const state: PillState = supply?.state ?? 'grey';
    const line = stateLine(state, supply?.red ?? 0, supply?.asOf ?? null, now);
    return {
      issuer,
      name: ISSUER_NAMES[issuer],
      symbol: tokens[0]!.symbol,
      chain_ids: [...new Set(tokens.flatMap((t) => t.chain_ids))].sort((a, b) => a - b),
      addresses: tokens.map((t) => t.address!.toLowerCase()),
      state,
      line,
      stamp: supply?.asOf?.kind === 'cursor' ? { block: supply.asOf.block, time: supply.asOf.time } : null,
      source: sourceOf(issuer, cmp, tokens[0]),
      primary: issuer === 'robinhood',
      pills: strip,
      tiles: versionTiles(slicesOf.get(issuer) ?? null, state, line),
      holders: holderLineOf(issuer),
    };
  });


  return {
    key: stock.key,
    ticker: stock.ticker,
    name: stock.name,
    isin: stock.isin,
    issuers: cards.length,
    chains: new Set(cards.flatMap((c) => c.chain_ids)).size,
    cards,
    coinbaseNote: !cmp.b20?.summary,
    lookAlikes: lookAlikesOf(stock),
    coinbaseToken: coinbaseTokenOf(cards, cmp),
  };
}

function coinbaseTokenOf(cards: readonly StockCard[], cmp: Comparison): B20PublicToken | null {
  const address = cards.find((c) => c.issuer === 'coinbase')?.addresses[0];
  return (address && cmp.b20?.summary?.tokens.find((t) => t.address.toLowerCase() === address)) || null;
}
