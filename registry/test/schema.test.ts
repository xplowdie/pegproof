import { describe, it, expect } from 'vitest';
import { validateRegistry, validateImpostors } from '../src/validate.js';

const good = [{
  ticker: 'NVDA', name: 'NVIDIA Robinhood Coin', underlying: 'NVDA (NASDAQ)',
  issuer: 'robinhood', chain_id: 4663,
  address: '0x72EAd0C700F07B645a8f91badd82be5C545b9D37', decimals: 18, standard: 'erc20',
  dividend_mechanism: { type: 'erc8056-ui-multiplier' },
  emission_mechanism: 'unknown', treasury_addresses: [],
  oracle_feed: null, verification: 'verified', status: 'active',
  first_seen: '2026-07-01', sources: [{ url: 'https://docs.robinhood.com/chain/', as_of: '2026-09-01' }],
}];

describe('registry schema', () => {
  it('accepts a well-formed record', () => {
    expect(validateRegistry(good).ok).toBe(true);
  });
  it('rejects a record with a float supply-like field or bad address', () => {
    const bad = [{ ...good[0], address: '0x123' }];
    const res = validateRegistry(bad);
    expect(res.ok).toBe(false);
    expect(res.errors.join(' ')).toContain('address');
  });
  it('rejects an impostor record without mimics', () => {
    const res = validateImpostors([{
      ticker: 'NVDA', name: 'NVDA', chain_id: 4663,
      address: '0xDeCF74e4AA6fF30b1612e65665AAF650BEdecbA3',
      classification: 'impostor', evidence: 'generic name equals ticker',
      sources: [{ url: 'https://dexscreener.com', as_of: '2026-09-01' }],
    }]);
    expect(res.ok).toBe(false);
    expect(res.errors.join(' ')).toContain('mimics');
  });
});
