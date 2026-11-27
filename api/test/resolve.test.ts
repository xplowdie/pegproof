import { describe, it, expect } from 'vitest';
import { resolveToken } from '../src/resolve.js';
import { REGISTRY, IMPOSTORS } from '../src/registry.gen.js';

describe('resolveToken', () => {
  it('resolves an unambiguous ticker, case-insensitively', () => {
    const r = resolveToken('adbe');
    expect(r.kind).toBe('token');
    if (r.kind === 'token') expect(r.entry.ticker).toBe('ADBE');
  });
  it('resolves a checksummed or lowercase address identically', () => {
    const e = REGISTRY[0];
    expect(resolveToken(e.address.toUpperCase().replace('0X', '0x'))).toEqual(resolveToken(e.address));
  });
  // No duplicate tickers in the real registry, so the branch is tested with a fixture.
  it('an ambiguous ticker returns candidates, not a guess', () => {
    const fixture = [
      { ticker: 'DUP', name: 'First • Robinhood Token', address: '0x01', decimals: 18 },
      { ticker: 'DUP', name: 'Second • Robinhood Token', address: '0x02', decimals: 18 },
    ];
    const r = resolveToken('DUP', fixture);
    expect(r.kind).toBe('candidates');
    if (r.kind === 'candidates') expect(r.candidates.map((c) => c.address)).toEqual(['0x01', '0x02']);
  });
  it('the real registry currently has no duplicate tickers (guards the fixture above from rotting)', () => {
    const seen = new Set<string>();
    for (const e of REGISTRY) {
      expect(seen.has(e.ticker)).toBe(false);
      seen.add(e.ticker);
    }
  });
  it('never resolves an impostor by ticker — returns unknown with suggestions', () => {
    const imp = IMPOSTORS[0];
    const r = resolveToken(imp.ticker);
    expect(r.kind).not.toBe('impostor');
  });
  // The real NVDA entry makes the test above pass trivially; without it, the ticker must still not
  // reach IMPOSTORS.
  it('a ticker matching only an impostor (no real registry collision to fall back on) returns unknown, never impostor', () => {
    const imp = IMPOSTORS[0]; // ticker NVDA
    const withoutRealMatch = REGISTRY.filter((e) => e.ticker !== imp.ticker);
    const r = resolveToken(imp.ticker, withoutRealMatch);
    expect(r.kind).toBe('unknown');
  });
  it('resolves an impostor by its exact address', () => {
    const imp = IMPOSTORS[0];
    const r = resolveToken(imp.address);
    expect(r.kind).toBe('impostor');
    if (r.kind === 'impostor') expect(r.entry.classification).toBe(imp.classification);
  });
  it('an unknown ticker returns suggestions, never a 500', () => {
    const r = resolveToken('ZZZZ');
    expect(r.kind).toBe('unknown');
  });
});
