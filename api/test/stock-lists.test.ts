import { describe, it, expect } from 'vitest';
import { buildStockIndex, stockIndex } from '../src/stocks.js';
import { listsCsv, listsTable } from '../src/stock-lists.js';
import type { ListedToken } from '../src/issuer-lists.js';
import type { B20View } from '../src/b20-read.js';
import { ISSUER_LISTS_AS_OF } from '../src/issuer-lists.gen.js';

// /compare's data: every stock any issuer lists, one cell per issuer, the overlaps that act as the
// comparison, and the same rows as CSV. Coinbase only behind the B20 switch.

const a = (c: string) => '0x' + c.repeat(40);
const listed = (over: Partial<ListedToken>): ListedToken => ({
  issuer: 'xstocks', symbol: 'Ax', name: 'A xStock', address: a('1'), chain_ids: [1, 56],
  underlying: 'A', underlying_isin: 'US0000000001', exchange: 'NYSE', coingecko_id: null, ...over,
});

const { stocks: INDEX } = buildStockIndex({
  robinhood: [
    { ticker: 'TSLA', name: 'Tesla • Robinhood Token', address: a('a') },
    { ticker: 'KSS', name: "Kohl's • Robinhood Token", address: a('9') },
  ],
  listed: [
    listed({ issuer: 'ondo', symbol: 'TSLAon', name: 'Tesla (Ondo Tokenized)', address: a('b'), chain_ids: [1], underlying: 'TSLA', underlying_isin: 'US88160R1014', exchange: null }),
    listed({ issuer: 'ondo', symbol: 'TSLAon', name: 'Tesla (Ondo Tokenized)', address: a('c'), chain_ids: [56], underlying: 'TSLA', underlying_isin: 'US88160R1014', exchange: null }),
    listed({ issuer: 'ondo', symbol: 'TSLAon', name: 'Tesla (Ondo Tokenized)', address: a('d'), chain_ids: [4663], underlying: 'TSLA', underlying_isin: 'US88160R1014', exchange: null }),
    listed({ symbol: 'TSLAx', name: 'Tesla xStock', address: a('e'), underlying: 'TSLA', underlying_isin: 'US88160R1014', exchange: 'NASDAQ' }),
    listed({ issuer: 'ondo', symbol: 'HOODon', name: 'Robinhood Markets (Ondo Tokenized)', address: a('f'), chain_ids: [1], underlying: 'HOOD', underlying_isin: 'US7707001027', exchange: null }),
    listed({ symbol: 'HOODx', name: 'Robinhood Markets xStock', address: a('2'), underlying: 'HOOD', underlying_isin: 'US7707001027', exchange: 'NASDAQ' }),
    listed({ symbol: 'KCOx', name: 'Kohl\'s & Co, "A" xStock', address: a('3'), underlying: 'KCO', underlying_isin: 'US0000000099', exchange: 'NYSE' }),
  ],
  bstocks: [],
});

const B20_ON = {
  summary: { version: 1, built_at: '2026-11-17T00:00:00Z', list: { last_check_day: '2026-11-10', last_ok_at: null, tokens: 1 }, tokens: [{ address: '0xB2' + '0'.repeat(38), symbol: 'TSLAc', name: 'Tesla Inc.', isin: 'US88160R1014' }] },
  lastBlock: 1,
  cursorTime: '2026-11-17T00:00:00Z',
} as unknown as B20View;

describe('listsTable', () => {
  const t = listsTable(INDEX, null);

  it('three columns without B20, each with its count and source; bStocks named as having no list', () => {
    expect(t.columns).toEqual([
      { issuer: 'robinhood', name: 'Robinhood', count: 2, source: 'own registry, checked every 10 min' },
      { issuer: 'ondo', name: 'Ondo', count: 2, source: `list copied ${ISSUER_LISTS_AS_OF.ondo}` },
      { issuer: 'xstocks', name: 'xStocks', count: 3, source: `list copied ${ISSUER_LISTS_AS_OF.xstocks}` },
    ]);
    expect(t.withoutList).toEqual(['bStocks']);
  });

  it('one row per stock, by ticker; a cell carries the symbol, the chains and every address', () => {
    expect(t.rows.map((r) => r.key)).toEqual(['HOOD', 'KCO', 'KSS', 'TSLA']);
    expect(t.total).toBe(4);
    const tsla = t.rows.find((r) => r.key === 'TSLA')!;
    expect(tsla.cells.ondo).toEqual({ symbol: 'TSLAon', chain_ids: [1, 56, 4663], addresses: [a('b'), a('c'), a('d')] });
    expect(tsla.cells.robinhood).toEqual({ symbol: 'TSLA', chain_ids: [4663], addresses: [a('a')] });
    expect(t.rows.find((r) => r.key === 'KCO')!.name).toBe('Kohl\'s & Co, "A"');
  });

  it('the overlaps, with their counts', () => {
    expect(t.overlaps.map((o) => [o.id, o.label, o.count])).toEqual([
      ['all', 'All', 4],
      ['every', 'On all three', 1],
      ['both:robinhood+ondo', 'Robinhood & Ondo', 1],
      ['both:robinhood+xstocks', 'Robinhood & xStocks', 1],
      ['both:ondo+xstocks', 'Ondo & xStocks', 2],
      ['only:robinhood', 'Only Robinhood', 1],
      ['only:ondo', 'Only Ondo', 0],
      ['only:xstocks', 'Only xStocks', 1],
    ]);
  });

  it('B20 on: a Coinbase column, its cell on TSLA, "On all four"', () => {
    const on = listsTable(INDEX, B20_ON);
    expect(on.columns.map((c) => c.issuer)).toEqual(['robinhood', 'ondo', 'xstocks', 'coinbase']);
    expect(on.columns[3]).toEqual({ issuer: 'coinbase', name: 'Coinbase', count: 1, source: 'list read 2026-11-10' });
    expect(on.rows.find((r) => r.key === 'TSLA')!.cells.coinbase).toEqual({ symbol: 'TSLAc', chain_ids: [8453], addresses: ['0xb2' + '0'.repeat(38)] });
    expect(on.overlaps.find((o) => o.id === 'every')).toMatchObject({ label: 'On all four', count: 1 });
  });
});

describe('a Coinbase token with no stock in the index', () => {
  const withZz = { ...B20_ON, summary: { ...B20_ON.summary!, tokens: [...B20_ON.summary!.tokens, { address: '0xB3' + '0'.repeat(38), symbol: 'ZZQQc', name: 'Zz Qq Inc.', isin: null }] } } as unknown as B20View;
  // Its page is served from B20's summary (withCoinbaseIndex), so its row links it like any other.
  it('is a row, linked to the page B20 gives it', () => {
    const t = listsTable(INDEX, withZz);
    expect(t.rows.find((r) => r.key === 'ZZQQ')).toMatchObject({ key: 'ZZQQ', name: 'Zz Qq Inc.' });
  });
});

describe('listsCsv', () => {
  const csv = listsCsv(listsTable(INDEX, null));
  const lines = csv.trimEnd().split(/\r?\n/);

  it('a header, then one quoted-where-needed row per stock', () => {
    expect(lines[0]).toBe(
      'ticker,name,isin,robinhood_symbol,robinhood_chains,robinhood_addresses,ondo_symbol,ondo_chains,ondo_addresses,xstocks_symbol,xstocks_chains,xstocks_addresses'
    );
    expect(lines).toHaveLength(5);
    expect(lines).toContain(`KCO,"Kohl's & Co, ""A""",US0000000099,,,,,,,KCOx,Ethereum;BNB Chain,${a('3')}`);
    expect(lines).toContain(`TSLA,Tesla,US88160R1014,TSLA,Robinhood Chain,${a('a')},TSLAon,Ethereum;BNB Chain;Robinhood Chain,${a('b')};${a('c')};${a('d')},TSLAx,Ethereum;BNB Chain,${a('e')}`);
    expect(csv).not.toContain('coinbase');
  });

  it('a text cell a spreadsheet would read as a formula gets a leading apostrophe', () => {
    const { stocks } = buildStockIndex({
      robinhood: [],
      listed: [listed({ symbol: 'EVLx', name: '=HYPERLINK("http://x") xStock', address: a('4'), underlying: 'EVL', underlying_isin: 'US0000000077', exchange: 'NYSE' })],
      bstocks: [],
    });
    const out = listsCsv(listsTable(stocks, null));
    expect(out).toContain(`EVL,"'=HYPERLINK(""http://x"")",US0000000077`);
  });

  it('B20 on: the Coinbase columns', () => {
    expect(listsCsv(listsTable(INDEX, B20_ON)).split(/\r?\n/)[0]).toContain(',coinbase_symbol,coinbase_chains,coinbase_addresses');
  });
});

describe('the real lists', () => {
  it('no empty key; the total is the index without stocks only found on chain; each count is the rows with that cell', () => {
    const t = listsTable(stockIndex(), null);
    expect(t.rows.some((r) => r.key === '')).toBe(false);
    expect(t.total).toBe([...stockIndex().values()].filter((s) => s.tokens.some((k) => k.basis !== 'found-on-chain')).length);
    for (const c of t.columns) expect(c.count, c.issuer).toBe(t.rows.filter((r) => r.cells[c.issuer]).length);
  });
});
