import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { readComparison, controlRows, pillsForToken, withCoinbase, type Comparison } from '../src/comparison.js';
import type { B20View } from '../src/b20-read.js';
import { QUESTIONS } from '../src/control.js';
import { stockByKey } from '../src/stocks.js';
import { stockView, versionTiles } from '../src/stock-view.js';
import type { Pill } from '../src/pills.js';
import type { SiteSnapshot } from '../src/reads.js';
import { applySchema } from './helpers/d1-budget.js';
import { ISSUER_LISTS_AS_OF } from '../src/issuer-lists.gen.js';

// One stock's top block as data: the issuers' cards (Robinhood first) with their five tiles and holder line, and
// the look-alikes, from the comparison every page already reads.

const TSLA = '0x322f0929c4625ed5bad873c95208d54e1c003b2d';
const NOW = new Date('2026-11-17T12:00:00Z');

async function comparison(): Promise<Comparison> {
  await applySchema(env.DB);
  const time = new Date(NOW.getTime() - 23 * 60_000).toISOString();
  const s = {
    as_of_time: time,
    as_of_block: 116_442_834,
    last_event_block: 116_442_834,
    tokens: [{ address: TSLA, ticker: 'TSLA', history: { status: 'match', diff: '0', checked_at: time } }],
  } as unknown as SiteSnapshot;
  await env.DB.prepare('INSERT INTO public_site_snapshot (id, json, as_of_time, as_of_block) VALUES (1, ?, ?, ?)').bind(JSON.stringify(s), time, s.as_of_block).run();
  await env.DB.prepare("INSERT INTO robinhood_list_check (id, last_check_day, open_findings) VALUES (1, ?, '[]')").bind(time.slice(0, 10)).run();
  return readComparison(env, NOW);
}

/** The comparison with TSLA's Supply pill replaced. */
function withSupply(c: Comparison, supply: Partial<Pill>): Comparison {
  const pills = c.rh.tokens.get(TSLA)!;
  const tokens = new Map(c.rh.tokens);
  tokens.set(TSLA, { ...pills, supply: { ...pills.supply, ...supply } });
  return { ...c, rh: { ...c.rh, tokens } };
}

describe('stockView', () => {
  let cmp: Comparison;
  beforeEach(async () => {
    cmp = await comparison();
  });

  it('TSLA: Robinhood first, then the home page order; 4 issuers (bStocks found on chain), 3 distinct chains', () => {
    const v = stockView(stockByKey('TSLA')!, cmp, NOW);
    const homeOrder = controlRows(cmp).map((r) => r.id).filter((id) => id === 'ondo' || id === 'xstocks' || id === 'bstocks');
    expect(v.cards.map((c) => c.issuer)).toEqual(['robinhood', ...homeOrder]);
    expect(v).toMatchObject({ key: 'TSLA', ticker: 'TSLA', name: 'Tesla', isin: 'US88160R1014', issuers: 4, chains: 3 });
    expect(v.cards[0]).toMatchObject({ primary: true, symbol: 'TSLA', chain_ids: [4663], addresses: [TSLA], source: null });
  });

  it("Ondo's card: three addresses, three chains, grey, its list and copy date", () => {
    const ondo = stockView(stockByKey('TSLA')!, cmp, NOW).cards.find((c) => c.issuer === 'ondo')!;
    expect(ondo.addresses).toHaveLength(3);
    expect(ondo.chain_ids).toEqual([1, 56, 4663]);
    expect(ondo).toMatchObject({ symbol: 'TSLAon', state: 'grey', line: 'Not checked yet', primary: false });
    expect(ondo.source).toBe(`Ondo Global Markets's published list, copied ${ISSUER_LISTS_AS_OF.ondo}`);
  });

  it("Robinhood's card follows its Supply pill", () => {
    const line = (c: Comparison) => stockView(stockByKey('TSLA')!, c, NOW).cards[0]!;
    const cursor = { kind: 'cursor' as const, block: 116_442_834, time: new Date(NOW.getTime() - 23 * 60_000).toISOString() };
    expect(line(withSupply(cmp, { state: 'green', asOf: cursor }))).toMatchObject({ state: 'green', line: 'Supply checked, 23 min ago', stamp: { block: 116_442_834, time: cursor.time } });
    expect(line(withSupply(cmp, { state: 'green', asOf: { ...cursor, time: new Date(NOW.getTime() - 20_000).toISOString() } })).line).toBe('Supply checked, just now');
    // Supply is the hourly full-history check: an hour and a bit is on time, a missed check is behind.
    expect(line(withSupply(cmp, { state: 'green', asOf: { ...cursor, time: new Date(NOW.getTime() - 65 * 60_000).toISOString() } })).line).toBe('Supply checked, 65 min ago');
    expect(line(withSupply(cmp, { state: 'green', asOf: { ...cursor, time: new Date(NOW.getTime() - 2 * 3_600_000 - 60_000).toISOString() } })).line).toBe('Supply checked, monitor behind');
    expect(line(withSupply(cmp, { state: 'green', asOf: null })).line).toBe('Supply checked');
    expect(line(withSupply(cmp, { state: 'red', red: 2 })).line).toBe('2 exceptions');
    expect(line(withSupply(cmp, { state: 'red', red: 1 })).line).toBe('1 exception');
    expect(line(withSupply(cmp, { state: 'open', open: 1 })).line).toBe('Open question');
    expect(line(withSupply(cmp, { state: 'grey', asOf: null })).line).toBe('Not checked yet');
    expect(line(withSupply(cmp, { state: 'grey', asOf: null })).stamp).toBeNull();
  });

  it("each card carries its token's five pills, as the comparison gives them", () => {
    const stock = stockByKey('TSLA')!;
    const v = stockView(stock, cmp, NOW);
    for (const card of v.cards) {
      const token = stock.tokens.find((t) => t.issuer === card.issuer)!;
      expect(card.pills, card.issuer).toEqual(pillsForToken(cmp)(token));
      expect(Object.keys(card.pills!), card.issuer).toEqual(['supply', 'minters', 'multiplier', 'token_list', 'issuer_actions']);
    }
  });

  it('no Coinbase card while the B20 switch is off, and the note says so', () => {
    const v = stockView(stockByKey('TSLA')!, cmp, NOW);
    expect(cmp.b20).toBeNull();
    expect(v.cards.some((c) => c.issuer === 'coinbase')).toBe(false);
    expect(v.coinbaseNote).toBe(true);
  });

  const TSLAC = '0xb2000000000000000000001e800a7f5189430cd0';
  const b20On = {
    summary: { version: 1, built_at: NOW.toISOString(), list: { last_check_day: '2026-11-10', last_ok_at: null, tokens: 1 }, tokens: [{ address: TSLAC, symbol: 'TSLAc', name: 'Tesla Inc.' }] },
    lastBlock: 38_000_100,
    cursorTime: null,
  } as unknown as B20View;

  it("each version's five tiles are its issuer's answers, with its holder line; Coinbase's B20 entry with the switch on", () => {
    const on = { ...cmp, b20: b20On } as Comparison;
    const v = stockView(withCoinbase(stockByKey('TSLA')!, b20On), on, NOW);
    const cb = v.cards.find((c) => c.issuer === 'coinbase')!;
    expect(cb.holders).toBe('One key holds three powers; another holds two.');
    expect(v.cards[0]!.holders).toBe('11 holders; no key holds two powers.');
    expect(cb.tiles.map((t) => t.question)).toEqual(['create', 'change', 'freeze', 'multiplier', 'supply']);
    expect(v.coinbaseToken?.address).toBe(TSLAC);
    const rows = new Map(controlRows(on).map((r) => [r.id, r]));
    for (const card of v.cards)
      for (const t of card.tiles.filter((x) => x.question !== 'supply')) {
        const s = rows.get(card.issuer)!.slices!.find((x) => x.question === t.question)!;
        expect(t, `${card.issuer} ${t.question}`).toEqual({ question: s.question, mark: s.mark, summary: s.summary, short: s.short });
      }
    expect(stockView(stockByKey('TSLA')!, cmp, NOW).coinbaseToken).toBeNull();
  });

  it("the supply tile follows this token's Supply state, in its own words", () => {
    const card = (c: Comparison) => stockView(stockByKey('TSLA')!, c, NOW).cards[0]!;
    expect(card(withSupply(cmp, { state: 'green', asOf: null })).tiles[4]).toEqual({ question: 'supply', mark: 'green', summary: 'Supply checked', short: 'Supply checked' });
    expect(card(withSupply(cmp, { state: 'red', red: 2 })).tiles[4]!.mark).toBe('red');
  });

  it('an issuer without answers: four grey design tiles, not read yet', () => {
    const t = versionTiles(null, 'grey', 'Not checked yet');
    expect(t.map((x) => [x.question, x.mark])).toEqual([['create', 'grey'], ['change', 'grey'], ['freeze', 'grey'], ['multiplier', 'grey'], ['supply', 'grey']]);
    expect(t[0]).toMatchObject({ summary: 'Not read yet.', short: 'Not read yet' });
  });

  it('HOOD: no Robinhood card, nothing primary', () => {
    const v = stockView(stockByKey('HOOD')!, cmp, NOW);
    expect(v.cards.length).toBeGreaterThan(0);
    expect(v.cards.every((c) => !c.primary && c.issuer !== 'robinhood')).toBe(true);
  });

  it('look-alikes come from the catalogues', () => {
    const v = stockView(stockByKey('TSLA')!, cmp, NOW);
    expect(v.lookAlikes.map((l) => l.address)).toContain('0x49eecfedd1c9a96e645fe745c1a422d17489ce41');
  });
});
