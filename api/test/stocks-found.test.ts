import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { buildStockIndex, stockByKey, stockIndex, type StockIndexInput } from '../src/stocks.js';
import { stockKey } from '../../registry/src/stock-key.js';
import { listsTable } from '../src/stock-lists.js';
import { listOf } from '../src/stock-json.js';
import { readComparison, type Comparison } from '../src/comparison.js';
import { stockView } from '../src/stock-view.js';
import { BSTOCKS_FOUND, BSTOCKS_FOUND_READ_ON } from '../src/issuer-lists.gen.js';
import { applySchema } from './helpers/d1-budget.js';

// bStocks publishes no address list: the tokens found on chain join the stock index, marked as found
// on chain, never as listed (spec 2026-11-26-home-first-screen).

const A = '0x' + 'AB'.repeat(20);
const base = (over: Partial<StockIndexInput> = {}): StockIndexInput => ({
  robinhood: [{ ticker: 'TSLA', name: 'Tesla • Robinhood Token', address: '0x' + 'a'.repeat(40) }],
  listed: [],
  bstocks: [],
  ...over,
});

describe('bStocks tokens found on chain in the stock index', () => {
  it('a found token joins its stock with its address, as found on chain', () => {
    const { stocks } = buildStockIndex(base({ bstocksFound: [{ address: A, symbol: 'TSLAB', name: 'Tesla, Inc.' }] }));
    const b = stocks.get('TSLA')!.tokens.find((t) => t.issuer === 'bstocks')!;
    expect(b).toEqual({ issuer: 'bstocks', symbol: 'TSLAB', chain_ids: [56], address: A.toLowerCase(), basis: 'found-on-chain', page: null });
  });

  it('BRK.BB is Berkshire B; a symbol without the B suffix is not mapped', () => {
    const { stocks, unmapped } = buildStockIndex(base({ bstocksFound: [{ address: A, symbol: 'BRK.BB', name: 'Berkshire Hathaway Inc.' }, { address: '0x' + 'cd'.repeat(20), symbol: 'TSLA', name: 'Tesla' }] }));
    expect(stocks.get(stockKey('BRK.B'))?.tokens.map((t) => t.symbol)).toEqual(['BRK.BB']);
    expect(unmapped).toContainEqual({ issuer: 'bstocks', symbol: 'TSLA', reason: 'no B suffix' });
  });

  it('the compiled index carries the tokens found on chain: TSLAB under Tesla', () => {
    expect(BSTOCKS_FOUND.length).toBeGreaterThan(100);
    expect(BSTOCKS_FOUND_READ_ON).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const b = stockByKey('TSLA')!.tokens.find((t) => t.issuer === 'bstocks')!;
    expect(b).toMatchObject({ symbol: 'TSLAB', basis: 'found-on-chain', chain_ids: [56] });
    expect(b.address).toMatch(/^0x[0-9a-f]{40}$/);
  });

  it('the lists table is the same with and without them: bStocks is not a published list', () => {
    const input = base({ listed: [] });
    const without = listsTable(buildStockIndex(input).stocks, null);
    const withFound = listsTable(buildStockIndex({ ...input, bstocksFound: [{ address: A, symbol: 'TSLAB', name: 'Tesla, Inc.' }] }).stocks, null);
    expect(withFound.overlaps).toEqual(without.overlaps);
    expect(withFound.total).toBe(without.total);
    expect(listsTable(stockIndex(), null).withoutList).toEqual(['bStocks']);
  });

  it('the stock JSON names where a found token comes from: the bStocks page and the day it was read', () => {
    const b = stockByKey('TSLA')!.tokens.find((t) => t.issuer === 'bstocks')!;
    expect(listOf(b)).toEqual({ source: 'https://pegproof.com/bstocks', as_of: BSTOCKS_FOUND_READ_ON });
  });

  describe('the stock page', () => {
    let cmp: Comparison;
    beforeEach(async () => {
      await applySchema(env.DB);
      cmp = await readComparison(env, new Date('2026-11-26T12:00:00Z'));
    });

    it("Tesla's bStocks card says found on chain, never a published list", () => {
      const card = stockView(stockByKey('TSLA')!, cmp, new Date('2026-11-26T12:00:00Z')).cards.find((c) => c.issuer === 'bstocks')!;
      expect(card.source).toBe(`Found on chain, not on an issuer list; read ${BSTOCKS_FOUND_READ_ON}`);
      expect(card.symbol).toBe('TSLAB');
    });
  });
});
