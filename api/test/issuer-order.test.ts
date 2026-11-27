import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import app from '../src/index.js';
import { orderIssuers, validateMarketValues, type MarketValues } from '../src/market-values.js';
import { MARKET_VALUES } from '../src/curated.gen.js';
import { applySchema } from './helpers/d1-budget.js';

const mv = (values: MarketValues['values']): MarketValues => ({
  source: 'CoinGecko',
  source_url: 'https://docs.coingecko.com/reference/rwa-overview',
  read_at: '2026-11-09T20:05:00.000Z',
  data_time: '2026-11-09T18:00:00.000Z',
  sha256: 'a'.repeat(64),
  values,
});

describe('orderIssuers', () => {
  it('largest first, an issuer with no value last', () => {
    expect(orderIssuers(mv({ robinhood: 156.6e6, coinbase: null, ondo: 923.8e6, xstocks: 1032.2e6, bstocks: 1323.1e6 }))).toEqual(['bstocks', 'xstocks', 'ondo', 'robinhood', 'coinbase']);
  });

  it('several without a value keep the issuers\' fixed order among themselves', () => {
    expect(orderIssuers(mv({ robinhood: null, coinbase: null, ondo: 1, xstocks: null, bstocks: null }))).toEqual(['ondo', 'robinhood', 'coinbase', 'xstocks', 'bstocks']);
  });
});

describe('validateMarketValues', () => {
  it('accepts the curated file, one value or null per issuer', () => {
    expect(Object.keys(MARKET_VALUES.values).sort()).toEqual(['bstocks', 'coinbase', 'ondo', 'robinhood', 'xstocks']);
  });
  it('refuses a negative value, a missing issuer, a short hash', () => {
    const good = mv({ robinhood: 1, coinbase: 1, ondo: 1, xstocks: 1, bstocks: 1 });
    expect(() => validateMarketValues({ ...good, values: { ...good.values, ondo: -1 } })).toThrow(/ondo/);
    const { bstocks: _, ...four } = good.values;
    expect(() => validateMarketValues({ ...good, values: four })).toThrow(/bstocks/);
    expect(() => validateMarketValues({ ...good, sha256: 'abc' })).toThrow(/sha256/);
  });
});

describe('the home in value order', () => {
  beforeEach(async () => applySchema(env.DB));

  it('/: names the source and its date, says pegproof did not check it, and hides Coinbase\'s value while B20 is off', async () => {
    const html = await (await app.fetch(new Request('https://x/'), env)).text();
    const order = [...html.matchAll(/<article class="iss-card" data-issuer="([a-z]+)"/g)].map((m) => m[1]);
    const shown = { ...MARKET_VALUES, values: { ...MARKET_VALUES.values, coinbase: null } };
    expect(order).toEqual(orderIssuers(shown));
    expect(order[order.length - 1]).toBe('coinbase');
    expect(html).toContain(`Market data from CoinGecko, ${MARKET_VALUES.data_time.slice(0, 10)}; not checked by pegproof.`);
    const coinbase = html.slice(html.indexOf('<article class="iss-card" data-issuer="coinbase">'));
    expect(coinbase.slice(0, coinbase.indexOf('</article>'))).not.toContain('class="card-val"');
    expect(html).not.toContain('<li class="vbar" data-issuer="coinbase">');
  });
});
