import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { validateImpostors, isSafeImpostorTicker } from '../src/validate.js';
import { buildRecords } from '../src/build.js';
import { buildImpostors } from '../../api/scripts/registry-build.js';
import type { Candidate, OnchainFacts } from '../src/types.js';

// Impostor tickers are attacker-chosen on-chain symbols. They may be lowercase or odd, so the rule
// refuses only characters that are dangerous where the ticker is shown or exported: control
// characters, bidi/invisible formatting characters, and a leading formula character (CSV injection).

const record = (ticker: string) => ({
  ticker, name: 'x', chain_id: 4663,
  address: '0xDeCF74e4AA6fF30b1612e65665AAF650BEdecbA3',
  classification: 'unknown', evidence: 'e',
  sources: [{ url: 'https://example.org', as_of: '2026-09-01' }],
});

const SAFE = ['NVDA', 'nvda', 'BRK.B', 'X-1', 'TSLA$', '$NVDA', 'Ñvda', 'NV DA', 'ＮＶＤＡ', 'NVDA🚀', '1', 'a+b', 'a=b'];
const UNSAFE = [
  '', 'NV\nDA', 'NVDA\r', '\tNVDA', 'NV\u0000DA', 'NV\u007fDA', 'NV\u0085DA',
  'NV‮DA', '‪NVDA', 'NV⁦DA', 'NV⁩', 'NV‏DA', 'NV​DA', '﻿NVDA', 'NV DA', 'NV؜DA',
  '=HYPERLINK("x")', '+NVDA', '-NVDA', '@NVDA',
];

describe('impostor ticker constraint', () => {
  it('every impostor in known_impostors.json passes the schema', () => {
    const data = JSON.parse(readFileSync(new URL('../data/known_impostors.json', import.meta.url), 'utf8'));
    const res = validateImpostors(data);
    expect(res.errors).toEqual([]);
    expect(res.ok).toBe(true);
  });

  for (const t of SAFE) {
    it(`accepts ${JSON.stringify(t)}`, () => {
      expect(isSafeImpostorTicker(t)).toBe(true);
      expect(validateImpostors([record(t)]).ok).toBe(true);
    });
  }
  for (const t of UNSAFE) {
    it(`rejects ${JSON.stringify(t)}`, () => {
      expect(isSafeImpostorTicker(t)).toBe(false);
      const res = validateImpostors([record(t)]);
      expect(res.ok).toBe(false);
      expect(res.errors.join(' ')).toContain('/0/ticker');
    });
  }

  it('buildRecords sends a forced-classification candidate with an unsafe symbol to pending, never to impostors', () => {
    const addr = '0xDeCF74e4AA6fF30b1612e65665AAF650BEdecbA3' as const;
    const candidates: Candidate[] = [{ chainId: 4663, address: addr, source: 'dune', sourceUrl: 'https://dune.com/x' }];
    const facts = new Map<string, OnchainFacts>([[addr.toLowerCase(), {
      address: addr, name: 'n', symbol: '=cmd|x', decimals: 18,
      totalSupply: '1', bytecodeHash: '0xabc0', asOfBlock: '1',
    }]]);
    const out = buildRecords({
      candidates, facts, treasuries: {}, today: '2026-09-02',
      forcedClassifications: { [addr.toLowerCase()]: { classification: 'unknown', evidence: 'e' } },
    });
    expect(out.impostors).toEqual([]);
    expect(out.pending).toHaveLength(1);
    expect(out.pending[0].reason).toMatch(/ticker/);
  });

  it('gen-registry refuses an impostor with an unsafe ticker', () => {
    const r = { ...record('NV‮DA'), classification: 'unknown' } as any;
    expect(() => buildImpostors([r])).toThrow(/ticker/);
    expect(buildImpostors([record('nvda') as any])).toHaveLength(1);
  });
});
