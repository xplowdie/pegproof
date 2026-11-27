import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { readComparison, controlRows, pillsForToken, type Comparison } from '../src/comparison.js';
import { QUESTIONS } from '../src/control.js';
import { stockByKey } from '../src/stocks.js';
import { QUESTION_SHORT, stockView } from '../src/stock-view.js';
import type { Pill } from '../src/pills.js';
import type { SiteSnapshot } from '../src/reads.js';
import { applySchema } from './helpers/d1-budget.js';
import { ISSUER_LISTS_AS_OF } from '../src/issuer-lists.gen.js';

// One stock's top block as data: the issuers' cards (Robinhood first), the short control grid and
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

  it('the grid: five questions, one cell per issuer on the page', () => {
    const v = stockView(stockByKey('TSLA')!, cmp, NOW);
    expect(v.grid.map((r) => r.label)).toEqual(QUESTIONS.map((q) => QUESTION_SHORT[q.id]));
    expect(QUESTIONS.map((q) => QUESTION_SHORT[q.id])).toEqual(['Create tokens', 'Change the contract', 'Freeze or take', 'Set the multiplier', 'Supply = history']);
    const rows = new Map(controlRows(cmp).map((r) => [r.id, r]));
    for (const row of v.grid) {
      expect(row.cells.map((c) => c.issuer)).toEqual(v.cards.map((c) => c.issuer));
      for (const cell of row.cells) {
        const want = rows.get(cell.issuer)?.slices?.find((s) => s.question === row.question) ?? null;
        expect(cell.slice, `${row.question} ${cell.issuer}`).toEqual(want);
      }
    }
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
