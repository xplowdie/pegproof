import { describe, it, expect } from 'vitest';
import { withCoinbase, withCoinbaseIndex } from '../src/comparison.js';
import { findStock, stockIndex } from '../src/stocks.js';
import type { B20View } from '../src/b20-read.js';

// Coinbase's tokens join the whole stock index once per request, by key, not stock by stock.

const view = (symbols: string[]): B20View =>
  ({ summary: { version: 1, built_at: '2026-11-26T00:00:00Z', list: { last_check_day: '2026-11-26', last_ok_at: null, tokens: symbols.length }, tokens: symbols.map((s, i) => ({ address: '0x' + String(i).padStart(40, '0'), symbol: s, name: s })) }, lastBlock: null, cursorTime: null }) as unknown as B20View;

describe('withCoinbaseIndex', () => {
  it('gives every stock what withCoinbase gives it, and a stock to each key only Coinbase lists', () => {
    const b20 = view(['TSLAc', 'NVDAc', 'NVDAc', 'NOPEc']);
    const merged = withCoinbaseIndex(stockIndex(), b20);
    expect(merged.size).toBe(stockIndex().size + 1);
    for (const [k, s] of stockIndex()) expect(merged.get(k), k).toEqual(withCoinbase(s, b20));
    expect(merged.get('NOPE')).toMatchObject({ key: 'NOPE', ticker: 'NOPE', tokens: [{ issuer: 'coinbase', symbol: 'NOPEc', chain_ids: [8453] }] });
  });

  it("a Coinbase-only stock carries Coinbase's name and ISIN, and is found by a whole word of it", () => {
    const b20 = view(['CAKEc']);
    (b20.summary!.tokens[0] as any).name = 'Cheesecake Factory Inc';
    (b20.summary!.tokens[0] as any).isin = 'US1630721017';
    const merged = withCoinbaseIndex(stockIndex(), b20);
    expect(merged.get('CAKE')).toMatchObject({ key: 'CAKE', ticker: 'CAKE', name: 'Cheesecake Factory Inc', isin: 'US1630721017' });
    expect(findStock('cheesecake', merged)).toMatchObject({ stock: { key: 'CAKE' }, byName: true });
    expect(findStock('cheese', merged)?.stock.key).toBe('CAKE');
    expect(findStock('pie', merged)).toBeUndefined();
    expect(findStock('cake', merged)).toMatchObject({ stock: { key: 'CAKE' }, byName: false });
    // Names only when asked: the ticker routes take keys.
    expect(findStock('cheesecake', merged, false)).toBeUndefined();
  });

  it('withCoinbase does not add a token the stock already has', () => {
    const b20 = view(['NOPEc']);
    const nope = withCoinbaseIndex(stockIndex(), b20).get('NOPE')!;
    expect(withCoinbase(nope, b20).tokens).toHaveLength(1);
  });

  it('is the index itself while B20 is off', () => {
    expect(withCoinbaseIndex(stockIndex(), null)).toBe(stockIndex());
  });
});
