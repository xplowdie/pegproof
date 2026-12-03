import { describe, it, expect } from 'vitest';
import { diffLists, formatListsDiff } from '../api/scripts/lists-diff.js';

const columns = (rows: Record<string, unknown>[]) =>
  Object.fromEntries(Object.keys(rows[0]).map((k) => [k, rows.map((r) => r[k])]));
const gen = (tokens: Record<string, unknown>[], solana: Record<string, unknown>[]) =>
  `export const ISSUER_LISTS_AS_OF = {"ondo":"2026-12-02"};\n` +
  `export const ISSUER_LISTS_JSON = ${JSON.stringify(JSON.stringify(columns(tokens)))};\n` +
  `export const SOLANA_LISTED_JSON = ${JSON.stringify(JSON.stringify(columns(solana)))};\n`;

const tok = (symbol: string, address: string, chain_ids = [1]) => ({ issuer: 'xstocks', symbol, name: symbol, address, chain_ids, underlying: symbol.slice(0, -1), underlying_isin: null, exchange: 'NASDAQ', coingecko_id: null });
const sol = (symbol: string, mint: string) => ({ issuer: 'ondo', symbol, name: symbol, mint, underlying: symbol.slice(0, -2), exchange: null });

describe('diffLists', () => {
  it('the same rows in another order are no change', () => {
    const a = gen([tok('AAPLx', '0xa'), tok('TSLAx', '0xb')], [sol('AAPLon', 'Mint1'), sol('TSLAon', 'Mint2')]);
    const b = gen([tok('TSLAx', '0xb'), tok('AAPLx', '0xa')], [sol('TSLAon', 'Mint2'), sol('AAPLon', 'Mint1')]);
    const d = diffLists(a, b);
    expect(d.changes).toBe(0);
    expect(formatListsDiff(d)).toEqual(['no row added, removed or changed (2 tokens, 2 Solana mints)']);
  });

  it('names each added, removed and changed row, by issuer and address or mint', () => {
    const a = gen([tok('AAPLx', '0xa'), tok('TSLAx', '0xb')], [sol('AAPLon', 'Mint1')]);
    const b = gen([tok('AAPLx', '0xa', [1, 56]), tok('ANTx', '0xc')], [sol('AAPLon', 'Mint1'), sol('ANTon', 'Mint3')]);
    const d = diffLists(a, b);
    expect(d.changes).toBe(4);
    expect(formatListsDiff(d)).toEqual([
      'tokens: 1 added, 1 removed, 1 changed (2 -> 2)',
      '  + xstocks ANTx 0xc chains 1',
      '  - xstocks TSLAx 0xb chains 1',
      '  ~ xstocks AAPLx 0xa: chain_ids [1] -> [1,56]',
      'Solana mints: 1 added, 0 removed, 0 changed (1 -> 2)',
      '  + ondo ANTon Mint3',
    ]);
  });

  it('a mint keeps its case: the same letters in another case are another mint', () => {
    const d = diffLists(gen([tok('AAPLx', '0xa')], [sol('AAPLon', 'MintA')]), gen([tok('AAPLx', '0xa')], [sol('AAPLon', 'minta')]));
    expect(d.solana.added.map((r) => r.mint)).toEqual(['minta']);
    expect(d.solana.removed.map((r) => r.mint)).toEqual(['MintA']);
  });

  it('a source without the generated lists is refused, not read as empty', () => {
    expect(() => diffLists('export const X = 1;\n', gen([tok('AAPLx', '0xa')], [sol('AAPLon', 'M')]))).toThrow(/ISSUER_LISTS_JSON/);
  });
});
