import { describe, it, expect } from 'vitest';
import { parseSeed, parseDuneCsv, dedupe } from '../src/candidates.js';

const SEED = JSON.stringify({ tokens: [
  { ticker: 'NVDA', address: '0x72EAd0C700F07B645a8f91badd82be5C545b9D37', chainId: 4663, official: true, source_class: 'catalog' },
]});
const SEED_WITH_PER_ENTRY_SOURCE = JSON.stringify({ tokens: [
  { ticker: 'NVDA', address: '0x72EAd0C700F07B645a8f91badd82be5C545b9D37', chainId: 4663, official: true, source_class: 'catalog',
    source: 'https://cdn.robinhood.com/ncw_assets/logos/0x72ead0c700f07b645a8f91badd82be5c545b9d37.png' },
]});
const CSV = [
  'blockchain,contract_address,symbol,extra',
  'robinhood,0x72ead0c700f07b645a8f91badd82be5c545b9d37,NVDA,x',
  'robinhood,0xDeCF74e4AA6fF30b1612e65665AAF650BEdecbA3,NVDA,y',
].join('\n');

describe('candidate ingestion', () => {
  it('parses seed with official hint and source_class', () => {
    const c = parseSeed(SEED, 'https://docs.robinhood.com/chain/contracts/');
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ chainId: 4663, ticker: 'NVDA', hintOfficial: true, source: 'seed', sourceClass: 'catalog' });
  });
  it('an entry with no per-entry source field falls back to the file-level sourceUrl', () => {
    const c = parseSeed(SEED, 'registry/sources/seed-robinhood.json (rwa.xyz catalog, on-chain verified)');
    expect(c[0].sourceUrl).toBe('registry/sources/seed-robinhood.json (rwa.xyz catalog, on-chain verified)');
  });
  it("provenance honesty: an entry's own `source` field (e.g. the CDN icon URL it was actually " +
     'extracted from) wins over the file-level sourceUrl fallback', () => {
    const c = parseSeed(SEED_WITH_PER_ENTRY_SOURCE, 'registry/sources/seed-robinhood.json (rwa.xyz catalog, on-chain verified)');
    expect(c).toHaveLength(1);
    expect(c[0].sourceUrl).toBe(
      'https://cdn.robinhood.com/ncw_assets/logos/0x72ead0c700f07b645a8f91badd82be5c545b9d37.png');
  });
  it('parses dune csv mapping blockchain name to chain id', () => {
    const c = parseDuneCsv(CSV, 'https://dune.com/x');
    expect(c).toHaveLength(2);
    expect(c[0]).toMatchObject({ chainId: 4663, source: 'dune', ticker: 'NVDA' });
  });
  it('dedupes case-insensitively, seed wins', () => {
    const seed = parseSeed(SEED, 'u1');
    const dune = parseDuneCsv(CSV, 'u2');
    const merged = dedupe([...dune, ...seed]);
    expect(merged).toHaveLength(2);
    const nvda = merged.find(x => x.address.toLowerCase() === '0x72ead0c700f07b645a8f91badd82be5c545b9d37');
    expect(nvda?.source).toBe('seed');
  });
});
