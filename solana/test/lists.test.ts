import { LIST_DATE, SOLANA_MINTS } from '../src/lists.gen.js';

it('holds the 26 Nov lists: 1,520 xStocks and 484 Ondo Solana mints, each once', () => {
  expect(LIST_DATE).toBe('2026-11-26');
  expect(SOLANA_MINTS.filter((m) => m.issuer === 'xstocks')).toHaveLength(1520);
  expect(SOLANA_MINTS.filter((m) => m.issuer === 'ondo')).toHaveLength(484);
  expect(new Set(SOLANA_MINTS.map((m) => m.mint)).size).toBe(2004);
  expect(SOLANA_MINTS.find((m) => m.symbol === 'AAPLx')?.mint).toBe('XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp');
});

it('every mint is base58 of 32 to 44 characters', () => {
  for (const m of SOLANA_MINTS) expect(m.mint).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
});
