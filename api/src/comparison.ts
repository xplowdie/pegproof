/**
 * The comparison for one request: the collector's one statement, plus the B20 summary and the
 * multiplier events when their switches are on (0 statements each when off), turned into pills per
 * token and per issuer. Shared by the home, /stock/{T} and /v1/stock/{T}.
 */
import { coinbaseUseLines, datedUseLines, useLines } from './record-of-use.js';
import type { ControlRecordJson } from './reads.js';
import { readB20, type B20View } from './b20-read.js';
import { designMark, liveMark, QUESTIONS, shortAnswer, sliceMark, type Mark } from './control.js';
import { CORPORATE_ACTIONS, ISSUER_FACTS, MARKET_VALUES } from './curated.gen.js';
import { orderIssuers, type MarketValues } from './market-values.js';
import type { Env } from './env.js';
import { ISSUER_LISTS_AS_OF } from './issuer-lists.gen.js';
import { listedSolanaMints, listedTokens } from './issuer-lists.js';
import { ISSUER_NAMES } from './lookup.js';
import { multiplierEnabled, readMultiplierEvents } from './mult-read.js';
import type { IssuerId, PillName } from './pill-types.js';
import type { Pill, PillAsOf, PillEvaluator } from './pills.js';
import { BASE_CHAIN_ID, coinbasePills, coinbaseStockKey, placeholderPills } from './pills/coinbase.js';
import { robinhoodMultiplierVerdicts } from './pills/multiplier.js';
import { robinhoodPills } from './pills/robinhood.js';
import { readComparisonData, type ComparisonData } from './reads.js';
import { REGISTRY } from './registry.gen.js';
import type { IssuerRow } from './render/home-page.js';
import type { Slice } from './render/control.js';
import { DESIGN_QUESTIONS, type IssuerFacts } from './issuer-facts.js';
import { CHAIN_NAMES } from './render/token-page.js';
import { stockKey } from '../../registry/src/stock-key.js';
import type { Stock, StockToken } from './stocks.js';

export interface Comparison {
  data: ComparisonData;
  b20: B20View | null;
  rh: ReturnType<PillEvaluator>;
  cb: ReturnType<PillEvaluator>;
}

/** Budget: 1 statement, +1 on the B20 database when B20_PUBLIC is on (none when the caller passes
 * `b20Read`, a view it already read for a stock only Coinbase lists), +1 on the multiplier database when
 * MULTIPLIER_PILL is on. */
export async function readComparison(env: Env, now: Date, b20Read?: B20View | null): Promise<Comparison> {
  const data = await readComparisonData(env.DB);
  const b20 = b20Read !== undefined ? b20Read : await readB20(env);
  const mult = robinhoodMultiplierVerdicts(await readMultiplierEvents(env), now);
  return {
    data,
    b20,
    rh: robinhoodPills(data, mult, now),
    cb: coinbasePills(b20, CORPORATE_ACTIONS, multiplierEnabled(env), now),
  };
}

const listsDay = (issuer: IssuerId): string | null => (issuer in ISSUER_LISTS_AS_OF ? ISSUER_LISTS_AS_OF[issuer as keyof typeof ISSUER_LISTS_AS_OF] : null);

/** The pill strip for one row of a stock: the evaluators' token pills, else grey dated by the list. */
export function pillsForToken(c: Comparison): (t: StockToken) => Record<PillName, Pill> | null {
  return (t) => {
    const a = t.address?.toLowerCase();
    if (t.issuer === 'robinhood' && a) return c.rh.tokens.get(a) ?? null;
    if (t.issuer === 'coinbase' && a) return c.cb.tokens.get(a) ?? null;
    return placeholderPills(t.issuer, listsDay(t.issuer));
  };
}

/** The stock with Coinbase's token for it added, when the B20 switch is on and Coinbase lists one. */
export function withCoinbase(stock: Stock, b20: B20View | null): Stock {
  if (!b20?.summary) return stock;
  const has = new Set(stock.tokens.map((t) => t.address));
  // A stock from the merged index already carries its Coinbase token.
  const extra: StockToken[] = b20.summary.tokens
    .filter((t) => coinbaseStockKey(t.symbol) === stock.key && !has.has(t.address.toLowerCase()))
    .map((t) => ({ issuer: 'coinbase', symbol: t.symbol, chain_ids: [BASE_CHAIN_ID], address: t.address.toLowerCase(), basis: 'published-list', page: null }));
  return extra.length > 0 ? { ...stock, tokens: [...stock.tokens, ...extra] } : stock;
}

/** withCoinbase over the whole index in one pass: Coinbase's tokens grouped by stock key once, so a
 * request does not compare every stock with every token; a key only Coinbase lists becomes a stock of
 * its own, named as Coinbase names it. The index itself while B20 is off. */
export function withCoinbaseIndex(index: ReadonlyMap<string, Stock>, b20: B20View | null): ReadonlyMap<string, Stock> {
  if (!b20?.summary) return index;
  const byKey = new Map<string, { tokens: StockToken[]; name: string; isin: string | null }>();
  for (const t of b20.summary.tokens) {
    const key = coinbaseStockKey(t.symbol);
    if (key === '') continue;
    const g = byKey.get(key) ?? { tokens: [], name: t.name || t.symbol, isin: t.isin ?? null };
    g.tokens.push({ issuer: 'coinbase', symbol: t.symbol, chain_ids: [BASE_CHAIN_ID], address: t.address.toLowerCase(), basis: 'published-list', page: null });
    byKey.set(key, g);
  }
  const merged = new Map([...index].map(([k, s]) => [k, byKey.has(k) ? { ...s, tokens: [...s.tokens, ...byKey.get(k)!.tokens] } : s]));
  for (const [key, g] of byKey) if (!merged.has(key)) merged.set(key, { key, ticker: key, name: g.name, isin: g.isin, tokens: g.tokens });
  return merged;
}

function chainsOf(issuer: 'ondo' | 'xstocks'): { where: string; count: number } {
  const tokens = listedTokens().filter((t) => t.issuer === issuer);
  const mints = listedSolanaMints().filter((m) => m.issuer === issuer);
  const chains = [...new Set(tokens.flatMap((t) => t.chain_ids))].sort((a, b) => a - b).map((c) => CHAIN_NAMES[c] ?? `chain ${c}`);
  // Ondo lists one entry per chain for the same token: count tokens by symbol, not entries. A Solana mint
  // is the same token on another chain (the 2026-12-02 lists: the same 1,520 and 484 symbols).
  return { where: [...chains, ...(mints.length ? ['Solana'] : [])].join(', '), count: new Set([...tokens, ...mints].map((t) => t.symbol)).size };
}

const factsOf = (id: IssuerId) => ISSUER_FACTS.find((f) => f.issuer === id) ?? null;

/** The values the home shows: Coinbase's is a Coinbase figure, hidden while B20_PUBLIC is off. */
export function shownValues(c: Comparison, m: MarketValues = MARKET_VALUES): MarketValues {
  return c.b20?.summary ? m : { ...m, values: { ...m.values, coinbase: null } };
}

/** The five issuer rows, largest value first (orderIssuers); an issuer without a value last. */
export function issuerRows(c: Comparison): IssuerRow[] {
  const shown = shownValues(c);
  const value = (id: IssuerId): IssuerRow['value'] => {
    const usd = shown.values[id];
    return usd === null ? null : { usd, source: shown.source, day: shown.data_time.slice(0, 10) };
  };
  const rows = fixedRows(c).map((r) => ({ ...r, value: value(r.id) }));
  return orderIssuers(shown).map((id) => rows.find((r) => r.id === id)!);
}

function fixedRows(c: Comparison): IssuerRow[] {
  const snap = c.data.snapshot;
  const rhAsOf: PillAsOf = snap ? { kind: 'cursor', block: snap.as_of_block, time: snap.as_of_time } : null;
  const cbOn = c.b20?.summary ?? null;
  const cbAsOf: PillAsOf = cbOn && c.b20?.lastBlock !== null && c.b20?.cursorTime ? { kind: 'cursor', block: c.b20.lastBlock!, time: c.b20.cursorTime } : null;
  const ondo = chainsOf('ondo');
  const xstocks = chainsOf('xstocks');
  const factsDay = (id: IssuerId): PillAsOf => {
    const day = factsOf(id)?.read_on ?? listsDay(id);
    return day ? { kind: 'facts', day } : null;
  };
  // The five answers' first summary when they exist: the old one-line control fact predates them.
  const control = (id: IssuerId) => factsOf(id)?.answers?.create.summary ?? factsOf(id)?.control ?? null;
  return [
    { id: 'robinhood', name: ISSUER_NAMES.robinhood, where: `Robinhood Chain, ${REGISTRY.length} tokens`, pills: c.rh.issuer, chainId: 4663, control: control('robinhood'), value: null, asOf: rhAsOf, page: '/robinhood' },
    { id: 'coinbase', name: ISSUER_NAMES.coinbase, where: cbOn ? `Base, ${cbOn.tokens.length} tokens` : 'Base', pills: c.cb.issuer, chainId: BASE_CHAIN_ID, control: control('coinbase'), value: null, asOf: cbAsOf ?? factsDay('coinbase'), page: '/coinbase' },
    { id: 'ondo', name: ISSUER_NAMES.ondo, where: `${ondo.where}, ${ondo.count.toLocaleString('en-US')} tokens`, pills: placeholderPills('ondo', listsDay('ondo')), chainId: 1, control: control('ondo'), value: null, asOf: factsDay('ondo'), page: '/ondo' },
    { id: 'xstocks', name: ISSUER_NAMES.xstocks, where: `${xstocks.where}, ${xstocks.count.toLocaleString('en-US')} tokens`, pills: placeholderPills('xstocks', listsDay('xstocks')), chainId: 1, control: control('xstocks'), value: null, asOf: factsDay('xstocks'), page: '/xstocks' },
    { id: 'bstocks', name: ISSUER_NAMES.bstocks, where: bstocksWhere(), pills: placeholderPills('bstocks', listsDay('bstocks')), chainId: 56, control: control('bstocks'), value: null, asOf: factsDay('bstocks'), page: '/bstocks' },
  ];
}

/** One issuer's row of the five questions; `slices` null when the issuer publishes no address list. */
export interface ControlRow {
  id: IssuerId;
  name: string;
  where: string;
  page: string;
  value: IssuerRow['value'];
  slices: Slice[] | null;
}

/** The pill whose items say what pegproof saw for a design question. */
const LIVE_PILL: Partial<Record<Slice['question'], PillName>> = { create: 'minters', multiplier: 'multiplier' };

/** Supply as measured: its mark, the sentence, and the two or three words for a cell. */
export type Supply = { mark: Mark; text: string; short: string };

/** The five slices for one issuer, in the questions' order: the four design answers coloured by the
 * rules and by what the checks saw, then supply as measured. */
export function controlRow(
  id: IssuerId,
  facts: IssuerFacts,
  pills: Record<PillName, Pill>,
  supply: Supply,
  record?: { control: ControlRecordJson | null | undefined; now: Date; b20?: B20View | null }
): Omit<ControlRow, 'name' | 'where' | 'page' | 'value'> {
  const answers = facts.answers;
  if (!answers) return { id, slices: null };
  const design = new Map(
    DESIGN_QUESTIONS.map((q) => {
      const a = answers[q];
      const live = LIVE_PILL[q] ? liveMark(pills[LIVE_PILL[q]!]) : null;
      const mark = sliceMark(designMark(a), live);
      return [q, { question: q, mark, text: a.text, summary: a.summary, short: shortAnswer(a, mark), sources: a.sources }] as const;
    })
  );
  const slices = QUESTIONS.map((q): Slice => (q.id === 'supply' ? { question: 'supply', ...supply, summary: supply.text, sources: [] } : design.get(q.id)!));
  // Only Robinhood's registry is read for its record of use.
  if (id === 'robinhood' && record) return { id, slices: slices.map((s) => ({ ...s, uses: useLines(s.question, record.control, record.now) })) };
  // Ondo and xStocks: the dated record the control-facts script read, under each answer that has one.
  if (id === 'ondo' || id === 'xstocks') {
    const dated = (q: Slice['question']) => (q === 'supply' ? [] : datedUseLines(answers[q].uses));
    return { id, slices: slices.map((s) => (dated(s.question).length ? { ...s, uses: dated(s.question) } : s)) };
  }
  // Coinbase's takes come from the B20 monitor, only with its switch on (b20 null when off).
  if (id === 'coinbase' && record?.b20) {
    const uses = coinbaseUseLines(record.b20, record.now);
    if (uses.length) return { id, slices: slices.map((s) => (s.question === 'freeze' ? { ...s, uses } : s)) };
  }
  return { id, slices };
}

/** Supply as a checks' pill measured it (Coinbase's, while B20 is on). */
export function pillSupply(p: Pill): Supply {
  if (p.state === 'grey') return { mark: 'grey', text: 'not checked yet', short: 'Not checked yet' };
  const short = p.state === 'red' ? `${p.red} of ${p.total} differ` : p.state === 'open' ? 'Open question' : `${p.checked} of ${p.total}`;
  return { mark: p.state, text: `${p.checked} of ${p.total} tokens checked against every mint and burn`, short };
}

function supplyOf(id: IssuerId, c: Comparison): Supply {
  if (id === 'robinhood') {
    const h = c.data.snapshot?.history;
    if (!h || h.total === 0) return { mark: 'grey', text: 'not checked yet', short: 'Not checked yet' };
    if (h.mismatch > 0) return { mark: 'red', text: `${h.mismatch} of ${h.total} tokens do not match every mint and burn`, short: `${h.mismatch} of ${h.total} differ` };
    const loading = h.loading ?? 0;
    const still = loading > 0 ? `; ${loading} still loading ${loading === 1 ? 'its' : 'their'} history` : '';
    return { mark: 'green', text: `${h.match} of ${h.total} tokens match every mint and burn, checked every 10 minutes${still}`, short: `${h.match} of ${h.total}` };
  }
  if (id === 'coinbase') {
    if (c.b20 === null) return { mark: 'grey', text: 'with the first B20 report', short: 'With the first B20 report' };
    return pillSupply(c.cb.issuer.supply);
  }
  return { mark: 'grey', text: 'not checked yet', short: 'Not checked yet' };
}

/** bStocks publishes no list: its tokens were found on chain, and the row says so (maintainer, 11-18). */
function bstocksWhere(): string {
  const f = factsOf('bstocks')?.found_on_chain;
  return f ? `BNB Chain, ${f.tokens.toLocaleString('en-US')} contracts found on chain, not on an issuer list` : 'BNB Chain';
}

/** The five issuers with their five slices, in issuerRows' order. */
export function controlRows(c: Comparison, now: Date = new Date()): ControlRow[] {
  return issuerRows(c).map((r) => {
    const facts = factsOf(r.id);
    const base = { name: r.name, where: r.where, page: r.page, value: r.value };
    if (!facts) return { id: r.id, ...base, slices: null };
    return { ...base, ...controlRow(r.id, facts, r.pills, supplyOf(r.id, c), { control: c.data.snapshot?.control, now, b20: c.b20 }) };
  });
}
