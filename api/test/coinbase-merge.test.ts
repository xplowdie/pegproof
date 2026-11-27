import { describe, it, expect } from 'vitest';
import { withCoinbase, withCoinbaseIndex } from '../src/comparison.js';
import { stockIndex } from '../src/stocks.js';
import type { B20View } from '../src/b20-read.js';

// Coinbase's tokens join the whole stock index once per request, by key, not stock by stock.

const view = (symbols: string[]): B20View =>
  ({ summary: { version: 1, built_at: '2026-11-26T00:00:00Z', list: { last_check_day: '2026-11-26', last_ok_at: null, tokens: symbols.length }, tokens: symbols.map((s, i) => ({ address: '0x' + String(i).padStart(40, '0'), symbol: s, name: s })) }, lastBlock: null, cursorTime: null }) as unknown as B20View;

describe('withCoinbaseIndex', () => {
  it('gives every stock what withCoinbase gives it', () => {
    const b20 = view(['TSLAc', 'NVDAc', 'NVDAc', 'NOPEc']);
    const merged = withCoinbaseIndex(stockIndex(), b20);
    expect(merged.size).toBe(stockIndex().size);
    for (const [k, s] of stockIndex()) expect(merged.get(k), k).toEqual(withCoinbase(s, b20));
  });

  it('is the index itself while B20 is off', () => {
    expect(withCoinbaseIndex(stockIndex(), null)).toBe(stockIndex());
  });
});
