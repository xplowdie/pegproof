import { describe, it, expect } from 'vitest';
import { scaled, pctChange, tokenFigures, siteAggregates, supplySentence, FLAT_BAND_PCT, type SummaryInput, type TokenFigures } from '../src/site-aggregates.js';

const base: SummaryInput = {
  ticker: 'NVDA', total_supply: '75162266130640000000000', decimals: 18,
  price_answer: '23791728091', price_decimals: 8, price_updated_at: 1791206126, price_paused: 0,
  supply_7d_ago: '80000000000000000000000', supply_30d_ago: null,
};

describe('scaled', () => {
  it('keeps six decimals of precision on 18-decimal amounts', () => {
    expect(scaled('75162266130640000000000', 18)).toBeCloseTo(75162.26613064, 6);
  });
  it('handles negative strings', () => {
    expect(scaled('-25000000000000000000', 18)).toBe(-25);
  });
});

describe('pctChange', () => {
  it.each([
    ['110', '100', 10],
    ['90', '100', -10],
  ])('%s vs %s', (now, before, pct) => expect(pctChange(now, before)).toBeCloseTo(pct, 9));
  it('null without a base, with a zero base, or with zero supply now', () => {
    expect(pctChange('100', null)).toBeNull();
    expect(pctChange('100', '0')).toBeNull();
    expect(pctChange('0', '100')).toBeNull();
    expect(pctChange(null, '100')).toBeNull();
  });
});

describe('tokenFigures', () => {
  it('USD is supply times the per-token price', () => {
    const f = tokenFigures(base);
    expect(f.price_usd).toBeCloseTo(237.91728091, 8);
    expect(f.usd).toBeCloseTo(75162.26613064 * 237.91728091, 0);
    expect(f.change_7d_pct).toBeCloseTo(-6.047, 2);
    expect(f.change_30d_pct).toBeNull();
  });
  it('a paused oracle keeps the price visible but yields no USD value', () => {
    const f = tokenFigures({ ...base, price_paused: 1 });
    expect(f.price_paused).toBe(true);
    expect(f.usd).toBeNull();
  });
  it('no feed: no price, no USD', () => {
    const f = tokenFigures({ ...base, price_answer: null, price_decimals: null, price_updated_at: null, price_paused: null });
    expect(f.price_usd).toBeNull();
    expect(f.usd).toBeNull();
    expect(f.price_paused).toBe(false);
  });
});

const fig = (ticker: string, change: number | null, usd: number | null = null): TokenFigures => ({
  ticker, supply: 1, price_usd: null, price_updated_at: null, price_paused: false, usd, change_7d_pct: change, change_30d_pct: null,
});

describe('siteAggregates', () => {
  const figs = [fig('A', 178.4, 100), fig('B', 72.5), fig('C', 0.4), fig('D', -0.4), fig('E', -72.8, 50), fig('F', -70), fig('G', null), fig('H', 36), fig('I', -65.7)];
  const a = siteAggregates(figs);
  it('counts with the flat band and ignores tokens without history', () => {
    expect(FLAT_BAND_PCT).toBe(0.5);
    expect(a.measured_7d).toBe(8);
    expect(a.grew_7d).toBe(3);
    expect(a.shrank_7d).toBe(3);
    expect(a.flat_7d).toBe(2);
  });
  it('sums USD over priced tokens only', () => {
    expect(a.total_usd).toBe(150);
    expect(a.priced_tokens).toBe(2);
  });
  it('top three each way, largest move first', () => {
    expect(a.top_growing.map((m) => m.ticker)).toEqual(['A', 'B', 'H']);
    expect(a.top_shrinking.map((m) => m.ticker)).toEqual(['E', 'F', 'I']);
  });
});

describe('supplySentence', () => {
  // The counts live in the distribution bar under it; the sentence names only the extremes, to
  // one decimal like the movers list.
  it('names the biggest rise and fall from a fixed template', () => {
    const a = siteAggregates([fig('MOD', 178.4), fig('AEHR', -72.8), fig('X', -10), fig('Y', 0.1)]);
    expect(supplySentence(a, 'Over the last 7 days')).toBe(
      'Over the last 7 days, the biggest rise in supply was MOD +178.4% and the biggest fall AEHR −72.8%.'
    );
  });
  it('omits an extreme that does not exist', () => {
    const a = siteAggregates([fig('X', -10), fig('Y', 0.1)]);
    expect(supplySentence(a, 'Over the last 7 days')).toBe('Over the last 7 days, the biggest fall in supply was X −10.0%.');
    const b = siteAggregates([fig('X', 12.34), fig('Y', 0.1)]);
    expect(supplySentence(b, 'Over the last 7 days')).toBe('Over the last 7 days, the biggest rise in supply was X +12.3%.');
  });
  it('says so when every token stayed within the flat band', () => {
    expect(supplySentence(siteAggregates([fig('X', 0.2)]), 'Over the last 7 days')).toBe(
      `Over the last 7 days, no token's supply moved by more than ${FLAT_BAND_PCT}% either way.`
    );
  });
  it('says so when nothing can be compared yet', () => {
    expect(supplySentence(siteAggregates([fig('X', null)]), 'Over the last 7 days')).toBe(
      'Not enough history yet to compare supply week over week.'
    );
  });
});
