import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { buildIssuerLists, parseCsv, readXstocksPages, ONDO_HEADER, type Manifest } from '../api/scripts/issuer-lists-build.js';

const enc = (s: string) => new TextEncoder().encode(s);
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const FLOORS = { ondo: 2, xstocks: 1 };

function ondoRow(over: Partial<Record<(typeof ONDO_HEADER)[number], string>>): string {
  const row: Record<string, string> = Object.fromEntries(ONDO_HEADER.map((h) => [h, '']));
  Object.assign(row, over);
  return ONDO_HEADER.map((h) => (/[",\n]/.test(row[h]!) ? `"${row[h]!.replace(/"/g, '""')}"` : row[h])).join(',');
}
const TSLAON = { Name: 'Tesla (Ondo Tokenized)', Symbol: 'TSLAon', 'CoinGecko API ID': 'tesla-ondo-tokenized-stock', 'Ethereum Deployed Address': '0xf6b1117ec07684D3958caD8BEb1b302bfD21103f', 'BSC Deployed Address': '0x2494b603319d4d9f9715c9f4496d9e0364b59d93', 'Solana Deployed Address': 'KeGv7bsfR4MheC1CkmnAVceoApjrkvBhHYjWb67ondo', 'HyperEVM Deployed Address': '0x417883b1709545f1211A25b00ad13455fC7F1bc5', 'Robinhood Chain Deployed Address': '0xb197f36c25ba9b66960688882a4dc595c6b04309', 'Stock Name': 'Tesla', 'Stock Ticker': 'TSLA', ISIN: 'US88160R1014', Description: 'TSLAon gives exposure, "similar" to TSLA, reinvesting dividends.' };
const USDON = { Name: 'Ondo U.S. Dollar Token', Symbol: 'USDon', 'Ethereum Deployed Address': '0xAcE8E719899F6E91831B18AE746C9A965c2119F1' };
const ondoCsv = (rows: string[], header = ONDO_HEADER.join(',')) => enc('﻿' + [header, ...rows].join('\r\n') + '\r\n');
const ONDO_RH = [{ ticker: 'TSLAon', address: '0xb197f36c25ba9b66960688882a4dc595c6b04309' }];

const TSLAX = {
  id: 'asset-tsla', name: 'Tesla xStock', symbol: 'TSLAx', isin: 'CH1234567890', underlyingSymbol: 'TSLA', underlyingIsin: 'US88160R1014',
  underlying: { exchange: { abbreviation: 'NASDAQ' } },
  deployments: [
    { network: 'Ethereum', address: '0x8ad3c73f833d3f9a523ab01476625f269aeb7cf0' },
    { network: 'BinanceSmartChain', address: '0x8AD3C73F833D3F9A523AB01476625F269AEB7CF0' },
    { network: 'Solana', address: 'XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB' },
    { network: 'Tron', address: 'TXyz' },
  ],
};
const page = (nodes: unknown[], hasNextPage = false) => enc(JSON.stringify({ nodes, page: { currentPage: 0, hasNextPage } }));

function inputs(o: { ondo?: Uint8Array; xs?: Uint8Array; ondoSha?: string; bstocks?: unknown } = {}) {
  const ondo = o.ondo ?? ondoCsv([ondoRow(TSLAON), ondoRow(USDON)]);
  const xs = o.xs ?? page([TSLAX]);
  const manifest: Manifest = {
    ondo: { url: 'https://docs.ondo.finance/addresses', fetched_at: '2026-11-09T15:00:00.000Z', files: [{ path: 'ondo/2026-11-09.csv.gz', sha256: o.ondoSha ?? sha(ondo), bytes: ondo.length }] },
    xstocks: { url: 'https://api.xstocks.fi/api/v2/public/assets', fetched_at: '2026-11-09T15:01:00.000Z', files: [{ path: 'xstocks/2026-11-09/p0.json.gz', sha256: sha(xs), bytes: xs.length }] },
  };
  const files = new Map<string, Uint8Array>([
    ['ondo/2026-11-09.csv.gz', ondo],
    ['xstocks/2026-11-09/p0.json.gz', xs],
  ]);
  const bstocks = o.bstocks ?? { source: 'https://example.com/bstocks', read_on: '2026-11-09', symbols: [{ symbol: 'TSLAB', underlying: 'TSLA' }] };
  return [manifest, files, ONDO_RH, bstocks] as const;
}

describe('parseCsv', () => {
  it('reads quoted fields with commas, quotes and line breaks, and drops a BOM', () => {
    expect(parseCsv('﻿a,b\r\n"x, y","say ""hi""\nthere"\r\n')).toEqual([['a', 'b'], ['x, y', 'say "hi"\nthere']]);
  });
});

describe('buildIssuerLists', () => {
  it('builds Ondo per address and xStocks per asset, keeping chains 1, 56 and 4663', () => {
    const built = buildIssuerLists(...inputs(), FLOORS);
    const ondo = built.tokens.filter((t) => t.issuer === 'ondo' && t.symbol === 'TSLAon');
    expect(ondo.map((t) => [t.address, t.chain_ids])).toEqual([
      ['0xf6b1117ec07684d3958cad8beb1b302bfd21103f', [1]],
      ['0x2494b603319d4d9f9715c9f4496d9e0364b59d93', [56]],
      ['0xb197f36c25ba9b66960688882a4dc595c6b04309', [4663]],
    ]);
    expect(ondo[0]).toMatchObject({ underlying: 'TSLA', underlying_isin: 'US88160R1014', coingecko_id: 'tesla-ondo-tokenized-stock', exchange: null });
    expect(built.tokens.find((t) => t.symbol === 'USDon')).toMatchObject({ underlying: null, chain_ids: [1] });
    const x = built.tokens.filter((t) => t.issuer === 'xstocks');
    expect(x).toEqual([
      { issuer: 'xstocks', symbol: 'TSLAx', name: 'Tesla xStock', address: '0x8ad3c73f833d3f9a523ab01476625f269aeb7cf0', chain_ids: [1, 56], underlying: 'TSLA', underlying_isin: 'US88160R1014', exchange: 'NASDAQ', coingecko_id: null },
    ]);
    // Solana is read by the Solana Worker: kept apart (built.solana), not dropped.
    expect(built.dropped).toEqual({ 'ondo:HyperEVM': 1, 'xstocks:Tron': 1 });
    expect(built.asOf).toEqual({ ondo: '2026-11-09', xstocks: '2026-11-09', bstocks: '2026-11-09' });
    expect(built.bstocks.symbols).toEqual([{ symbol: 'TSLAB', underlying: 'TSLA' }]);
  });

  it('keeps every Solana deployment with its underlying stock, the mint as written (base58 is case-sensitive)', () => {
    const built = buildIssuerLists(...inputs(), FLOORS);
    expect(built.solana).toEqual([
      { issuer: 'ondo', symbol: 'TSLAon', name: 'Tesla (Ondo Tokenized)', mint: 'KeGv7bsfR4MheC1CkmnAVceoApjrkvBhHYjWb67ondo', underlying: 'TSLA', exchange: null },
      { issuer: 'xstocks', symbol: 'TSLAx', name: 'Tesla xStock', mint: 'XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB', underlying: 'TSLA', exchange: 'NASDAQ' },
    ]);
  });

  it('a malformed Solana address fails, naming the symbol', () => {
    const bad = { ...TSLAX, deployments: [{ network: 'Solana', address: '0x8ad3c73f833d3f9a523ab01476625f269aeb7cf0' }] };
    expect(() => buildIssuerLists(...inputs({ xs: page([bad]) }), FLOORS)).toThrow(/xstocks: TSLAx has a malformed Solana address/);
    expect(() => buildIssuerLists(...inputs({ ondo: ondoCsv([ondoRow({ ...TSLAON, 'Solana Deployed Address': 'not base58 0OIl' }), ondoRow(USDON)]) }), FLOORS)).toThrow(/ondo: TSLAon has a malformed Solana Deployed Address/);
  });

  it('a copy whose hash differs from the manifest fails, naming the file', () => {
    expect(() => buildIssuerLists(...inputs({ ondoSha: '0'.repeat(64) }), FLOORS)).toThrow(/ondo\/2026-11-09\.csv\.gz/);
  });

  it('fewer rows than the floor fail; so does a list that is empty', () => {
    expect(() => buildIssuerLists(...inputs(), { ondo: 3, xstocks: 1 })).toThrow(/ondo.*2 rows.*3/);
    expect(() => buildIssuerLists(...inputs({ xs: page([]) }), { ondo: 2, xstocks: 0 })).toThrow(/xstocks.*empty/);
  });

  it('a changed CSV header fails', () => {
    const extra = ondoCsv([ondoRow(TSLAON)], ONDO_HEADER.join(',') + ',New Column');
    expect(() => buildIssuerLists(...inputs({ ondo: extra }), FLOORS)).toThrow(/header/);
    const missing = ondoCsv([ondoRow(TSLAON)], ONDO_HEADER.slice(0, -1).join(','));
    expect(() => buildIssuerLists(...inputs({ ondo: missing }), FLOORS)).toThrow(/header/);
  });

  it("the CSV's Robinhood Chain column must equal ondo.json, naming the symbol", () => {
    const moved = ondoCsv([ondoRow({ ...TSLAON, 'Robinhood Chain Deployed Address': '0x' + '1'.repeat(40) }), ondoRow(USDON)]);
    expect(() => buildIssuerLists(...inputs({ ondo: moved }), FLOORS)).toThrow(/TSLAon/);
  });

  it('an xStocks asset missing a field the build reads fails', () => {
    const { deployments, ...noDeployments } = TSLAX;
    expect(() => buildIssuerLists(...inputs({ xs: page([noDeployments]) }), FLOORS)).toThrow(/deployments/);
  });

  it('a bStocks file with an address anywhere fails: no address from a third-party table', () => {
    const b = { source: 'https://example.com', read_on: '2026-11-09', symbols: [{ symbol: 'TSLAB', underlying: 'TSLA', address: '0x5b19' }] };
    expect(() => buildIssuerLists(...inputs({ bstocks: b }), FLOORS)).toThrow(/address/);
  });

  it('an xStocks asset listed twice fails: the paging skipped another one', () => {
    expect(() => buildIssuerLists(...inputs({ xs: page([TSLAX, TSLAX]) }), FLOORS)).toThrow(/xstocks: TSLAx appears twice/);
  });
});

describe('readXstocksPages', () => {
  const asset = (id: string) => ({ id, symbol: `${id}x` });
  // At size 2 the API repeats B at a page boundary and never sends D; at size 3 it sends each asset once.
  const API: Record<number, string[][]> = { 2: [['A', 'B'], ['B', 'C'], ['E']], 3: [['A', 'B', 'C'], ['D', 'E']] };
  const fake = (api: Record<number, string[][]>) => {
    const calls: string[] = [];
    const get = async (n: number, size: number) => {
      calls.push(`${size}:${n}`);
      const pages = api[size]!;
      return page(pages[n]!.map(asset), n < pages.length - 1);
    };
    return { get, calls };
  };
  const ids = (pages: Uint8Array[]) => pages.flatMap((p) => JSON.parse(new TextDecoder().decode(p)).nodes.map((n: { id: string }) => n.id));

  it('keeps the first page size that sends each asset once, and says which size repeated what', async () => {
    const { get, calls } = fake(API);
    const read = await readXstocksPages(get, { sizes: [2, 3] });
    expect(read.size).toBe(3);
    expect(ids(read.pages)).toEqual(['A', 'B', 'C', 'D', 'E']);
    expect(read.skipped).toEqual([{ size: 2, repeated: ['Bx'] }]);
    expect(calls).toEqual(['2:0', '2:1', '2:2', '3:0', '3:1']);
  });

  it('fails naming the repeated assets when every page size repeats one', async () => {
    const { get } = fake(API);
    await expect(readXstocksPages(get, { sizes: [2] })).rejects.toThrow(/xstocks: Bx came twice at every page size \(2\)/);
  });

  it('an asset without an id fails, naming it', async () => {
    await expect(readXstocksPages(async () => page([{ symbol: 'Ax' }]), { sizes: [1] })).rejects.toThrow(/xstocks: Ax has no id/);
  });

  it('fails when the pages do not end within the page limit', async () => {
    const { get } = fake({ 1: [['A'], ['B'], ['C']] });
    await expect(readXstocksPages(get, { sizes: [1], maxPages: 2 })).rejects.toThrow(/more than 2 pages/);
  });
});
