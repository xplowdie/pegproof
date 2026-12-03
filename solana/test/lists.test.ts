import { LIST_DATE, SOLANA_MINTS } from '../src/lists.gen.js';

// Not pinned to one copy: the daily list job (.superpowers/ops/lists-auto.sh) tests every new copy with this file.
// The floors are the build's (api/scripts/issuer-lists-build.ts FLOORS); the 2026-12-02 copy held 1,520 and 484.
it('holds the copied lists: xStocks and Ondo Solana mints above their floors, each mint once', () => {
  expect(LIST_DATE).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(SOLANA_MINTS.filter((m) => m.issuer === 'xstocks').length).toBeGreaterThanOrEqual(1_400);
  expect(SOLANA_MINTS.filter((m) => m.issuer === 'ondo').length).toBeGreaterThanOrEqual(400);
  expect(new Set(SOLANA_MINTS.map((m) => m.mint)).size).toBe(SOLANA_MINTS.length);
  expect(SOLANA_MINTS.find((m) => m.symbol === 'AAPLx')?.mint).toBe('XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp');
});

it('every mint is base58 of 32 to 44 characters', () => {
  for (const m of SOLANA_MINTS) expect(m.mint).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
});
