import { describe, expect, it } from 'vitest';
import { listedSolanaMints } from '../src/issuer-lists.js';
import { solanaMintsOfStock, stockOfSolanaMint } from '../src/solana-stocks.js';
import { stockIndex } from '../src/stocks.js';

const TSLAX = 'XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB';

describe("a stock's Solana mints", () => {
  it("TSLA has Ondo's and xStocks' mints, in the cards' issuer order", () => {
    expect(solanaMintsOfStock('TSLA').map((m) => [m.issuer, m.symbol])).toEqual([
      ['ondo', 'TSLAon'],
      ['xstocks', 'TSLAx'],
    ]);
  });

  it('a mint finds its stock; base58 is case-sensitive, so another spelling finds nothing', () => {
    expect(stockOfSolanaMint(TSLAX)).toBe('TSLA');
    expect(stockOfSolanaMint(TSLAX.toLowerCase())).toBeUndefined();
    expect(stockOfSolanaMint('0x8ad3c73f833d3f9a523ab01476625f269aeb7cf0')).toBeUndefined();
  });

  it('joins by the stock index rules: an asset on a non-US exchange, or with no stock, has no stock page', () => {
    const all = listedSolanaMints();
    const lse = all.find((m) => m.issuer === 'xstocks' && m.exchange === 'LSE')!;
    expect(lse).toBeDefined();
    expect(stockOfSolanaMint(lse.mint)).toBeUndefined();
    const usdon = all.find((m) => m.symbol === 'USDon')!;
    expect(stockOfSolanaMint(usdon.mint)).toBeUndefined();
  });

  it('every joined mint names a stock on a page; most of the 2,004 join (1,657 on the 2026-12-02 lists)', () => {
    const joined = listedSolanaMints().filter((m) => stockOfSolanaMint(m.mint));
    for (const m of joined) expect(stockIndex().has(stockOfSolanaMint(m.mint)!)).toBe(true);
    expect(joined.length).toBeGreaterThan(1_600);
    const perStock = new Map<string, number>();
    for (const m of joined) perStock.set(stockOfSolanaMint(m.mint)!, (perStock.get(stockOfSolanaMint(m.mint)!) ?? 0) + 1);
    // One mint per issuer and stock: the stock page shows at most two Solana cards.
    expect(Math.max(...perStock.values())).toBe(2);
    expect(solanaMintsOfStock('NO-SUCH-STOCK')).toEqual([]);
  });
});
