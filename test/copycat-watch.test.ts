import { describe, expect, it } from 'vitest';
import {
  collectCopycats,
  companyName,
  matchCopycat,
  newCopycats,
  otherIssuerAddressSet,
  otherIssuerOf,
  realLiquidityUsd,
  renderReport,
  type DexPair,
  type Official,
} from '../scripts/copycat-watch.js';
import { loadOtherIssuers } from '../registry/src/other-issuers.js';

const NVDA: Official = { ticker: 'NVDA', name: 'NVIDIA • Robinhood Token', address: '0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC' };
const AAPL: Official = { ticker: 'AAPL', name: 'Apple • Robinhood Token', address: '0x0000000000000000000000000000000000000a01' };
const OFFICIALS = [NVDA, AAPL];
const WETH = { address: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73', name: 'Wrapped Ether', symbol: 'WETH' };

function pair(base: { address: string; name?: string; symbol?: string }, over: Partial<DexPair> = {}): DexPair {
  return {
    chainId: 'robinhood', pairAddress: `0xp${base.address.slice(4)}`, baseToken: base, quoteToken: WETH,
    priceUsd: '0.001', priceNative: '0.0000003', volume: { h24: 10 }, txns: { h24: { buys: 2, sells: 1 } },
    liquidity: { usd: 500_000, base: 1e9, quote: 0.0007 }, pairCreatedAt: Date.UTC(2026, 9, 4), ...over,
  };
}

describe('copycat watch matching', () => {
  it('strips the registry suffix to the company name', () => {
    expect(companyName('NVIDIA • Robinhood Token')).toBe('NVIDIA');
    expect(companyName('SPDR S&P 500 ETF Trust • Robinhood Token')).toBe('SPDR S&P 500 ETF Trust');
  });

  it('matches a registry ticker, then a whole company name, then "Robinhood" in the name', () => {
    expect(matchCopycat({ address: '0x1', symbol: 'nvda', name: 'whatever' }, OFFICIALS)).toEqual({ imitates: NVDA, reason: 'ticker' });
    expect(matchCopycat({ address: '0x1', symbol: 'NVIDIA', name: 'NVIDIA AI' }, OFFICIALS)).toEqual({ imitates: NVDA, reason: 'name' });
    expect(matchCopycat({ address: '0x1', symbol: 'GOLD', name: 'Robinhood Gold' }, OFFICIALS)).toEqual({ imitates: null, reason: 'robinhood-in-name' });
    expect(matchCopycat({ address: '0x1', symbol: 'PEPE', name: 'Pepe' }, OFFICIALS)).toBeNull();
  });

  it('needs the whole company word: "Applebee" is not Apple', () => {
    expect(matchCopycat({ address: '0x1', symbol: 'BEE', name: 'Applebee Coin' }, OFFICIALS)).toBeNull();
    expect(matchCopycat({ address: '0x1', symbol: 'APL', name: 'Apple' }, OFFICIALS)?.imitates).toBe(AAPL);
  });
});

describe('copycat watch figures', () => {
  it('real liquidity is twice the USD on the other side of the pool, not DexScreener\'s figure', () => {
    // 0.0007 WETH at 0.001 / 0.0000003 = $3,333.33 per WETH -> $2.33 a side
    expect(realLiquidityUsd(pair({ address: '0x1' }))).toBeCloseTo(2 * 0.0007 * (0.001 / 0.0000003), 6);
    expect(realLiquidityUsd(pair({ address: '0x1' }, { priceNative: undefined }))).toBe(0);
  });

  it('folds pairs per token, skips registry tokens and non-copies, and counts real liquidity only where the copy is the base', () => {
    const copy = { address: '0xA3284897ad7c8FED700b04f573Cf64E4f6c10f2c', name: ' NVIDIA Robinhood Token ', symbol: 'NVDA' };
    const pairs = [
      pair(copy),
      pair(copy, { pairAddress: '0xp2', volume: { h24: 5 }, pairCreatedAt: Date.UTC(2026, 9, 1) }),
      pair({ address: NVDA.address, name: NVDA.name, symbol: 'NVDA' }),
      pair({ address: '0x00000000000000000000000000000000000000ff', name: 'Pepe', symbol: 'PEPE' }),
      { ...pair(WETH), baseToken: WETH, quoteToken: copy, pairAddress: '0xp3' },
      { ...pair(copy), chainId: 'base', pairAddress: '0xp4' },
    ];
    const found = collectCopycats(pairs, OFFICIALS);
    expect([...found.keys()]).toEqual([copy.address.toLowerCase()]);
    const c = found.get(copy.address.toLowerCase())!;
    expect(c).toMatchObject({ imitates: 'NVDA', reason: 'ticker', pairs: 3, volH24: 25, txnsH24: 9, firstPair: '2026-10-01' });
    expect(c.realLiqUsd).toBeCloseTo(2 * realLiquidityUsd(pairs[0]!), 6);
  });

  it('new = not catalogued and not reviewed, most traded first', () => {
    const mk = (a: string, v: number) => pair({ address: a, name: `NVIDIA ${a.slice(-1)}`, symbol: 'X' }, { pairAddress: `0xp${a}`, volume: { h24: v } });
    const found = collectCopycats([mk('0x01', 1), mk('0x02', 9), mk('0x03', 5), mk('0x04', 7)], OFFICIALS);
    const fresh = newCopycats(found, new Set(['0x01']), new Set(['0x04']));
    expect(fresh.map((c) => c.address)).toEqual(['0x02', '0x03']);
  });
});

describe('copycat watch report', () => {
  it('quotes attacker-chosen names so they cannot break the table', () => {
    const found = collectCopycats([pair({ address: '0x05', name: 'Coinbase | Official\nTeam', symbol: 'NVDA' })], OFFICIALS);
    const fresh = newCopycats(found, new Set(), new Set());
    const md = renderReport('2026-10-20', { queries: 1, failed: 0, pairs: 1 }, fresh, new Map(), [], 16);
    const row = md.split('\n').find((l) => l.includes('0x05'))!;
    expect(row).toContain('"Coinbase \\| Official\\nTeam"');
    expect(row).toContain('not read (over the per-run limit)');
    expect(md).toContain('1 new candidate(s); 0 of 16 catalogued look-alikes have pairs.');
  });
});

describe('other issuers\' tokens', () => {
  it('Ondo\'s NVDAon matches NVIDIA by name, and the real other-issuers list keeps it and the BMNRon copy out of the report', async () => {
    const nvdaOn = { address: '0xf1b95ae4e7700b962714702ea53784dc8492a856', name: 'NVIDIA (Ondo Tokenized)', symbol: 'NVDAon' };
    const copy = { address: '0x05d8e73787acd02c70a9c43dd6f0443e3b8d3d77', name: 'BitMine Immersion Technologies (Ondo Tokenized)', symbol: 'BMNRon' };
    expect(matchCopycat(nvdaOn, OFFICIALS)).toEqual({ imitates: NVDA, reason: 'name' });
    const others = otherIssuerAddressSet(await loadOtherIssuers(new URL('../registry/sources/other-issuers', import.meta.url).pathname));
    expect(others.size).toBe(16);
    expect(others.has(nvdaOn.address)).toBe(true);
    expect(others.has(copy.address)).toBe(true);
    const found = collectCopycats([pair(nvdaOn)], OFFICIALS);
    expect(found.size).toBe(1);
    expect(newCopycats(found, others, new Set())).toEqual([]);
  });
});

describe('a token the other issuer bridged after its list was taken', () => {
  const SOURCES = [{
    issuer: 'ondo', issuer_name: 'Ondo Global Markets', chain_id: 4663, source: { url: 'https://example.test/a', as_of: '2026-10-28' }, verification: 'v',
    tokens: [{ ticker: 'NVDAon', name: 'NVIDIA (Ondo Tokenized)', underlying: 'NVDA', address: '0x01' }, { ticker: 'QQQon', name: 'Invesco QQQ (Ondo Tokenized)', underlying: 'QQQ', address: '0x02' }],
    look_alikes: [],
  }];

  it('is recognised by the issuer\'s name or slug in the name, or by its symbol suffix', () => {
    expect(otherIssuerOf({ name: 'Amazon (Ondo Tokenized)', symbol: 'AMZNon' }, SOURCES)).toBe('Ondo Global Markets');
    expect(otherIssuerOf({ name: 'Amazon.com', symbol: 'AMZNon' }, SOURCES)).toBe('Ondo Global Markets');
    expect(otherIssuerOf({ name: 'Amazon ondo wrapper', symbol: 'X' }, SOURCES)).toBe('Ondo Global Markets');
    expect(otherIssuerOf({ name: 'Ondo Global Markets AMZN', symbol: 'X' }, SOURCES)).toBe('Ondo Global Markets');
  });

  it('does not catch a plain Robinhood-style copy, or a word that only contains the slug', () => {
    expect(otherIssuerOf({ name: 'NVIDIA', symbol: 'NVDA' }, SOURCES)).toBeNull();
    expect(otherIssuerOf({ name: 'Random Londoner Fund', symbol: 'LON' }, SOURCES)).toBeNull();
    expect(otherIssuerOf({ name: 'Amazon', symbol: 'on' }, SOURCES)).toBeNull();
  });

  it('is reported in its own section, not as a copy candidate', () => {
    const c = collectCopycats([pair({ address: '0x07', name: 'NVIDIA (Ondo Tokenized)', symbol: 'NVDAon' })], OFFICIALS).get('0x07')!;
    const md = renderReport('2026-10-30', { queries: 1, failed: 0, pairs: 1 }, [], new Map(), [], 16, [{ copy: c, issuer: 'Ondo Global Markets' }]);
    expect(md).toContain("## Possibly another issuer's own token (refresh that issuer's list)");
    expect(md).toContain('0 new candidate(s)');
    expect(md).toContain('0x07');
    expect(renderReport('d', { queries: 1, failed: 0, pairs: 1 }, [], new Map(), [], 16)).not.toContain('Possibly another');
  });
});
