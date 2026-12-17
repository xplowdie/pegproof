import { describe, expect, it } from 'vitest';
import {
  carryOver,
  catalogueEntry,
  collectCopycats,
  companyName,
  decideCopycat,
  matchCopycat,
  newCopycats,
  otherIssuerAddressSet,
  otherIssuerOf,
  realLiquidityUsd,
  renderReport,
  settle,
  type Copycat,
  type DexPair,
  type Official,
} from '../scripts/copycat-watch.js';
import { mergeCatalogue } from '../scripts/copycat-apply.js';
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

describe('the rule that decides a candidate read on-chain', () => {
  const off = (ticker: string, company: string, address = `0x${ticker.toLowerCase().padStart(40, '0')}`): Official =>
    ({ ticker, name: `${company} • Robinhood Token`, address });
  const SATS = off('SATS', 'EchoStar');
  const PENG = off('PENG', 'Penguin Solutions');
  const COIN = off('COIN', 'Coinbase');
  const AMC = off('AMC', 'AMC Entertainment');
  const SPCX = off('SPCX', 'Space Exploration Technologies Corp. Class A Common Stock');
  const ANT = off('ANT', 'Anthropic, PBC Class A Common Stock');
  const GOOGL = off('GOOGL', 'Alphabet Class A');
  const JNJ = off('JNJ', 'Johnson & Johnson');
  const AMZN = off('AMZN', 'Amazon');

  it('says look-alike only for the exact ticker with Robinhood\'s own "Robinhood Token" in the name, whole or cut short', () => {
    expect(decideCopycat({ name: 'Anthropic, PBC Class A Common Stock • Robinhood Token', symbol: 'ANT' }, ANT))
      .toMatchObject({ verdict: 'look-alike', rule: 'robinhood-token-name' });
    expect(decideCopycat({ name: 'Alphabet Class A  Robinhood Toke', symbol: 'GOOGL' }, GOOGL).verdict).toBe('look-alike');
    expect(decideCopycat({ name: 'Circle Internet Group • Robinhoodtoken', symbol: 'nvda' }, NVDA).verdict).toBe('look-alike');
    // "Robinhood" alone may be a legacy Robinhood product: it names NVIDIA, so it is unclassified.
    expect(decideCopycat({ name: 'NVIDIA Robinhood Coin', symbol: 'NVDA' }, NVDA)).toMatchObject({ verdict: 'unclassified', rule: 'names-company' });
  });

  it('catalogues a name that names the company as unclassified, even the company\'s name alone', () => {
    expect(decideCopycat({ name: 'Apple', symbol: 'AAPL' }, AAPL)).toMatchObject({ verdict: 'unclassified', rule: 'names-company' });
    expect(decideCopycat({ name: 'Johnson & Johnson', symbol: 'JNJ' }, JNJ).verdict).toBe('unclassified');
    expect(decideCopycat({ name: 'AMC Theatres', symbol: 'AMC' }, AMC).verdict).toBe('unclassified');
    expect(decideCopycat({ name: 'NVIDIA (Ondo Tokenized)', symbol: 'NVDA' }, NVDA)).toMatchObject({ verdict: 'unclassified', rule: 'other-issuer-name' });
  });

  it('leaves out a common word or meme on the ticker, another symbol, and a token that copies no registry ticker', () => {
    expect(decideCopycat({ name: 'sats', symbol: 'SATS' }, SATS)).toMatchObject({ verdict: 'not-a-copy', rule: 'unrelated-name' });
    expect(decideCopycat({ name: 'peng', symbol: 'peng' }, PENG).verdict).toBe('not-a-copy');
    expect(decideCopycat({ name: 'COIN', symbol: 'COIN' }, COIN).verdict).toBe('not-a-copy');
    // The company's usual short name is not in the registry name: an override, by hand, if ever.
    expect(decideCopycat({ name: 'SpaceX', symbol: 'SPCX' }, SPCX).verdict).toBe('not-a-copy');
    expect(decideCopycat({ name: 'Amazon Coin', symbol: 'AMAZON' }, AMZN)).toMatchObject({ verdict: 'not-a-copy', rule: 'other-symbol' });
    expect(decideCopycat({ name: 'ROBINHOOD', symbol: 'HOOD' }, undefined)).toMatchObject({ verdict: 'not-a-copy', rule: 'no-registry-token' });
  });

  it('never closes a "Robinhood Token" name that matches no ticker: a token not synced yet, or a near-miss symbol', () => {
    // Robinhood's own MNST was a candidate on 12-13, two days before the registry sync listed it.
    expect(decideCopycat({ name: 'Monster • Robinhood Token', symbol: 'MNST' }, undefined))
      .toMatchObject({ verdict: 'undecided', rule: 'robinhood-token-name-unmatched' });
    expect(decideCopycat({ name: 'Apple • Robinhood Token', symbol: '\u0410APL' }, AAPL).verdict).toBe('undecided'); // Cyrillic A
    expect(decideCopycat({ name: 'Apple • Robinhood Token', symbol: '\uFF21\uFF21\uFF30\uFF2C' }, AAPL).verdict).toBe('look-alike'); // full-width AAPL
  });

  it('settles each decided candidate into catalogue, not-a-copy or undecided, and leaves an unread one out', () => {
    const cc = (address: string, imitates: string | null) => ({ address, imitates, name: '', symbol: '' }) as unknown as Copycat;
    const fresh = [cc('0x01', 'AAPL'), cc('0x02', 'AAPL'), cc('0x03', null), cc('0x04', 'AAPL')];
    const v = (address: string, name: string, symbol: string, o: Official | undefined) => [address.toLowerCase(), { address, name, symbol, decision: decideCopycat({ name, symbol }, o) }] as const;
    const verified = new Map([v('0x01', 'Apple', 'AAPL', AAPL), v('0x02', 'sats', 'AAPL', AAPL), v('0x03', 'Monster • Robinhood Token', 'MNST', undefined)]);
    const r = settle('2026-12-20', fresh, verified, [AAPL]);
    expect(r.toCatalogue.map((e) => [e.address, e.classification])).toEqual([['0x01', 'unknown']]);
    expect(r.notCopies.map((e) => e.address)).toEqual(['0x02']);
    expect(r.notCopies[0]!.verdict).toBe('not a copy (rule unrelated-name: the exact ticker, and a name that does not name the company)');
    expect(r.undecided.map((e) => e.address)).toEqual(['0x03']);
  });

  it('carries earlier reports\' open candidates once each, with the newest read, and drops the closed ones', () => {
    const cc = (address: string) => ({ address, imitates: 'AAPL', name: 'x', symbol: 'AAPL' }) as unknown as Copycat;
    const { carried, facts } = carryOver([
      { fresh: [cc('0xA1'), cc('0xB2')], verified: [{ address: '0xA1', name: 'old', symbol: 'AAPL', decision: null }] },
      { fresh: [cc('0xA1'), cc('0xC3')], verified: [{ address: '0xA1', name: 'Apple', symbol: 'AAPL', decision: null }, { address: '0xC3', name: '', symbol: '', decision: null, error: 'timeout' }] },
    ], new Set(['0xb2']));
    expect(carried.map((c) => c.address)).toEqual(['0xA1', '0xC3']);
    expect(facts.get('0xa1')).toEqual({ name: 'Apple', symbol: 'AAPL' });
    expect(facts.has('0xc3')).toBe(false);
  });

  it('a catalogue entry: impostor with the official address as mimics, unclassified without, both saying which rule', () => {
    const fact = { address: '0x9d891A34f2BA6f925Ce038b09F558C29908Be6a7', name: 'ANTHROPIC • Robinhood Token', symbol: 'ANT' };
    const look = catalogueEntry('2026-12-15', fact, ANT, decideCopycat(fact, ANT));
    expect(look).toMatchObject({ ticker: 'ANT', chain_id: 4663, address: fact.address, classification: 'impostor', mimics: ANT.address.toLowerCase() });
    expect(look.evidence).toContain('rule robinhood-token-name');
    expect(look.sources).toEqual([{ url: 'copycat watch 2026-12-15 (DexScreener search), on-chain name()/symbol() read 2026-12-15', as_of: '2026-12-15' }]);
    const apple = { address: '0x33d901D3D5e9a768BB06676c11E302Bcbbc8b2DC', name: 'Apple', symbol: 'AAPL' };
    const un = catalogueEntry('2026-12-15', apple, AAPL, decideCopycat(apple, AAPL));
    expect(un.classification).toBe('unknown');
    expect(un).not.toHaveProperty('mimics');
  });

  it('apply adds only what is neither catalogued nor official', () => {
    const e = (address: string) => catalogueEntry('d', { address, name: 'Apple', symbol: 'AAPL' }, AAPL, decideCopycat({ name: 'Apple', symbol: 'AAPL' }, AAPL));
    const { merged, added, skipped } = mergeCatalogue([e('0xAA')], [e('0xaa'), e('0xBB'), e('0xCC'), e('0xbb')], new Set(['0xcc']));
    expect(added.map((x) => x.address)).toEqual(['0xBB']);
    expect(merged.map((x) => x.address)).toEqual(['0xAA', '0xBB']);
    expect(skipped.map((x) => x.why)).toEqual(['already catalogued', 'in the registry (official)', 'already catalogued']);
  });
});
