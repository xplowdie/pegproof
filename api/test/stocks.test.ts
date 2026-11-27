import { describe, it, expect } from 'vitest';
import { buildStockIndex, stockByKey, stockIndex, stocksByName, type StockIndexInput } from '../src/stocks.js';
import type { ListedToken } from '../src/issuer-lists.js';

const listed = (over: Partial<ListedToken>): ListedToken => ({
  issuer: 'xstocks', symbol: 'Ax', name: 'A xStock', address: '0x' + '1'.repeat(40), chain_ids: [1, 56],
  underlying: 'A', underlying_isin: 'US0000000001', exchange: 'NYSE', coingecko_id: null, ...over,
});
const input = (over: Partial<StockIndexInput> = {}): StockIndexInput => ({
  robinhood: [{ ticker: 'TSLA', name: 'Tesla • Robinhood Token', address: '0x' + 'a'.repeat(40) }],
  listed: [
    listed({ issuer: 'ondo', symbol: 'TSLAon', name: 'Tesla (Ondo Tokenized)', address: '0x' + 'b'.repeat(40), chain_ids: [1], underlying: 'TSLA', underlying_isin: 'US88160R1014', exchange: null }),
    listed({ symbol: 'TSLAx', name: 'Tesla xStock', address: '0x' + 'c'.repeat(40), underlying: 'TSLA', underlying_isin: 'US88160R1014', exchange: 'NASDAQ' }),
  ],
  bstocks: [{ symbol: 'TSLAB', underlying: 'TSLA' }],
  ...over,
});

describe('buildStockIndex', () => {
  it('joins one stock across issuers, Robinhood first, bStocks without an address', () => {
    const { stocks, isinMismatches } = buildStockIndex(input());
    expect(isinMismatches).toEqual([]);
    const tsla = stocks.get('TSLA')!;
    expect(tsla).toMatchObject({ key: 'TSLA', ticker: 'TSLA', name: 'Tesla', isin: 'US88160R1014' });
    expect(tsla.tokens.map((t) => [t.issuer, t.symbol, t.address === null ? null : t.address.slice(0, 4), t.basis, t.page])).toEqual([
      ['robinhood', 'TSLA', '0xaa', 'registry', '/t/TSLA'],
      ['ondo', 'TSLAon', '0xbb', 'published-list', '/t/0x' + 'b'.repeat(40)],
      ['xstocks', 'TSLAx', '0xcc', 'published-list', '/t/0x' + 'c'.repeat(40)],
      ['bstocks', 'TSLAB', null, 'published-list', null],
    ]);
  });

  it('BRK.B and BRK-B are one stock; GOOG and GOOGL are two', () => {
    const { stocks } = buildStockIndex(
      input({
        listed: [
          listed({ symbol: 'BRK.Bx', underlying: 'BRK.B', underlying_isin: 'US0846707026' }),
          listed({ issuer: 'ondo', symbol: 'BRK-Bon', underlying: 'BRK-B', underlying_isin: 'US0846707026', exchange: null, address: '0x' + '2'.repeat(40) }),
          listed({ symbol: 'GOOGx', underlying: 'GOOG', underlying_isin: 'US02079K1079', address: '0x' + '3'.repeat(40) }),
          listed({ symbol: 'GOOGLx', underlying: 'GOOGL', underlying_isin: 'US02079K3059', address: '0x' + '4'.repeat(40) }),
        ],
      })
    );
    expect(stocks.get('BRKB')!.tokens.map((t) => t.symbol)).toEqual(['BRK-Bon', 'BRK.Bx']);
    expect(stocks.has('GOOG') && stocks.has('GOOGL')).toBe(true);
  });

  it('an asset listed outside the US stays off the stock pages, even with a US ticker', () => {
    const { stocks, unmapped } = buildStockIndex(input({ listed: [listed({ symbol: 'BAx', underlying: 'BA', underlying_isin: 'GB0002634946', exchange: 'LSE' })] }));
    expect(stocks.has('BA')).toBe(false);
    expect(unmapped).toContainEqual({ issuer: 'xstocks', symbol: 'BAx', reason: 'listed on LSE' });
  });

  it('an xStocks asset with no exchange joins only a stock another issuer already lists', () => {
    const noExchange = listed({ symbol: 'TSLAx', underlying: 'TSLA', underlying_isin: 'US88160R1014', exchange: null, address: '0x' + 'c'.repeat(40) });
    const lone = listed({ symbol: 'PDDx', underlying: 'PDD', underlying_isin: 'US7223041028', exchange: null, address: '0x' + '5'.repeat(40) });
    const { stocks, unmapped } = buildStockIndex(input({ listed: [input().listed[0]!, noExchange, lone] }));
    expect(stocks.get('TSLA')!.tokens.map((t) => t.symbol)).toContain('TSLAx');
    expect(stocks.has('PDD')).toBe(false);
    expect(unmapped).toContainEqual({ issuer: 'xstocks', symbol: 'PDDx', reason: 'no exchange given' });
  });

  it('rows with one US ticker and different ISINs join by ticker; the difference is reported, xStocks ISIN kept', () => {
    const { stocks, isinMismatches } = buildStockIndex(
      input({ listed: [input().listed[0]!, listed({ symbol: 'TSLAx', underlying: 'TSLA', underlying_isin: 'US0000000009', exchange: 'NASDAQ' })], bstocks: [] })
    );
    expect(stocks.get('TSLA')!.tokens.map((t) => t.symbol)).toEqual(['TSLA', 'TSLAon', 'TSLAx']);
    expect(stocks.get('TSLA')!.isin).toBe('US0000000009');
    expect(isinMismatches).toEqual(['TSLA: ondo TSLAon US88160R1014, xstocks TSLAx US0000000009']);
  });
});

describe('the compiled stock index', () => {
  it('Tesla is at Robinhood, Ondo and xStocks, and found on chain at bStocks; found by key or by name', () => {
    const tsla = stockByKey('tsla')!;
    expect(new Set(tsla.tokens.map((t) => t.issuer))).toEqual(new Set(['robinhood', 'ondo', 'xstocks', 'bstocks']));
    expect(tsla.tokens.filter((t) => t.issuer === 'bstocks').map((t) => t.basis)).toEqual(['found-on-chain']);
    expect(stocksByName('tesla').map((s) => s.key)).toEqual(['TSLA']);
    expect(stockByKey('BRK.B')).toBe(stockByKey('BRKB'));
  });
});

describe('only stocks', () => {
  it('a list row with no US ticker is not a stock (Ondo\'s USDon, ticker "-")', () => {
    const { stocks, unmapped } = buildStockIndex(
      input({ listed: [listed({ issuer: 'ondo', symbol: 'USDon', name: 'Ondo U.S. Dollar Token', underlying: '-', underlying_isin: null, exchange: null, address: '0x' + 'd'.repeat(40) })] })
    );
    expect([...stocks.keys()]).not.toContain('');
    expect(stocks.has('TSLA')).toBe(true);
    expect(unmapped).toContainEqual({ issuer: 'ondo', symbol: 'USDon', reason: 'no US ticker' });
    expect(stockIndex().has('')).toBe(false);
  });
});
