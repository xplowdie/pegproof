import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { csvCell, registryChainCsv } from '../src/csv.js';
import type { RegistryRecord } from '../src/types.js';

// One CSV cell encoder for the build-time CSVs (registry/data/robinhood-chain.csv and
// api/public/registry.csv), matching the runtime writer api/src/render/csv.ts `cell`: a text cell a
// spreadsheet would read as a formula gets a leading apostrophe; plain numerals stay exact.

describe('csvCell', () => {
  it.each([
    ['=HYPERLINK("https://evil.example","x")', `"'=HYPERLINK(""https://evil.example"",""x"")"`],
    ['+1+1', "'+1+1"],
    ['-1+cmd', "'-1+cmd"],
    ['@SUM(A1)', "'@SUM(A1)"],
    ['\tX', "'\tX"],
    ['\rX', `"'\rX"`],
  ])('neutralises a formula-leading cell %j', (input, expected) => {
    expect(csvCell(input)).toBe(expected);
  });

  it('leaves plain numerals (including negatives) exact', () => {
    expect(csvCell('-5')).toBe('-5');
    expect(csvCell('-0.25')).toBe('-0.25');
    expect(csvCell('18')).toBe('18');
  });

  it('quotes commas, quotes and line breaks; leaves ordinary text alone', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('a\nb')).toBe('"a\nb"');
    expect(csvCell('NVIDIA • Robinhood Token')).toBe('NVIDIA • Robinhood Token');
  });
});

describe('registryChainCsv (registry/scripts/export-csv.ts)', () => {
  const record = (o: Partial<RegistryRecord> = {}): RegistryRecord => ({
    ticker: 'ADBE', name: 'Adobe • Robinhood Token', underlying: 'ADBE', issuer: 'robinhood',
    chain_id: 4663, address: '0x232b8ed6377be97813853b0ac104c4cda8378d1b', decimals: 18, standard: 'erc20',
    dividend_mechanism: null, emission_mechanism: 'treasury',
    treasury_addresses: ['0xcfaece2151502da2a21d47234ae1f08618a60a94'], redemption_addresses: [],
    oracle_feed: null, verification: 'rpc-only', status: 'active', first_seen: '2026-09-02',
    sources: [{ url: 'x', as_of: '2026-09-02' }], ...o,
  });

  it('neutralises a formula-shaped on-chain name and ticker', () => {
    const csv = registryChainCsv([record({ name: '=HYPERLINK("https://evil.example")', ticker: '@X' })]);
    const row = csv.split('\n')[1];
    expect(row.startsWith("'@X,")).toBe(true);
    expect(row).toContain(`"'=HYPERLINK(""https://evil.example"")"`);
  });

  // The committed robinhood-chain.csv predates the latest robinhood-chain.json (192 vs 194 rows,
  // older emission data), so it cannot be the reference. What must hold: for the current registry,
  // the neutralising encoder writes exactly what the previous quote-only encoder wrote.
  it('for the current registry, output is byte-identical to the previous quote-only encoder', () => {
    const records = JSON.parse(readFileSync(new URL('../data/robinhood-chain.json', import.meta.url), 'utf8')) as RegistryRecord[];
    const cols = ['ticker', 'name', 'issuer', 'chain_id', 'address', 'decimals', 'emission_mechanism',
      'treasury_addresses', 'verification', 'status', 'first_seen'] as const;
    const legacyEsc = (v: unknown) => { const s = Array.isArray(v) ? v.join('|') : String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const legacy = [cols.join(','), ...records.map((r) => cols.map((c) => legacyEsc(r[c])).join(','))].join('\n') + '\n';
    expect(records.length).toBeGreaterThan(190);
    expect(registryChainCsv(records)).toBe(legacy);
  });
});
