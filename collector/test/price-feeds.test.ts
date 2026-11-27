import { describe, it, expect } from 'vitest';
import { descriptionMatchesTicker, feedForToken } from '../src/price-feeds.js';
import { PRICE_FEEDS } from '../src/price-feeds.gen.js';
import { REGISTRY } from '../src/registry.gen.js';

describe('descriptionMatchesTicker', () => {
  it.each([
    ['RHNVDA / USD', 'NVDA', true],
    ['Robinhood NVDA / USD', 'NVDA', true],
    ['Robinhood DELL-USD', 'DELL', true],
    ['Robinhood SGOV-USD', 'SGOV', true],
    ['RHMU / USD', 'MU', true],
    ['RHMU / USD', 'U', false],
    ['RHMU / USD', 'MUX', false],
    ['Robinhood NVDA / USD', 'NVD', false],
    ['BTC / USD', 'BTC', false],
    ['Robinhood NVDA / EUR', 'NVDA', false],
  ])('%s vs %s -> %s', (description, ticker, expected) => {
    expect(descriptionMatchesTicker(description, ticker)).toBe(expected);
  });
});

describe('PRICE_FEEDS (committed, generated)', () => {
  const registryByTicker = new Map(REGISTRY.map((r) => [r.ticker, r.address]));

  it('every entry names a registry token and its own address', () => {
    for (const f of PRICE_FEEDS) {
      expect(registryByTicker.get(f.ticker)).toBe(f.token);
    }
  });

  it('every recorded on-chain description matches its ticker', () => {
    for (const f of PRICE_FEEDS) expect(descriptionMatchesTicker(f.description, f.ticker)).toBe(true);
  });

  it('addresses are lower-case 20-byte hex and unique per token', () => {
    const seen = new Set<string>();
    for (const f of PRICE_FEEDS) {
      expect(f.token).toMatch(/^0x[0-9a-f]{40}$/);
      expect(f.feed).toMatch(/^0x[0-9a-f]{40}$/);
      expect(seen.has(f.token)).toBe(false);
      seen.add(f.token);
      expect(f.decimals).toBeGreaterThan(0);
    }
  });

  it('feedForToken looks up case-insensitively and misses cleanly', () => {
    const first = PRICE_FEEDS[0];
    expect(feedForToken(first.token.toUpperCase().replace('0X', '0x'))?.feed).toBe(first.feed);
    expect(feedForToken('0x0000000000000000000000000000000000000001')).toBeUndefined();
  });
});
