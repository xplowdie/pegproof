import { describe, it, expect } from 'vitest';
import { classifyCollider, buildRecords, findExistingRecord, mergeSources } from '../src/build.js';
import type { Candidate, OnchainFacts, RegistryRecord } from '../src/types.js';

const OFFICIAL = '0x72EAd0C700F07B645a8f91badd82be5C545b9D37' as const;
const FAKE = '0xDeCF74e4AA6fF30b1612e65665AAF650BEdecbA3' as const;

const facts = (addr: `0x${string}`, name: string, symbol = 'NVDA'): OnchainFacts => ({
  address: addr, name, symbol, decimals: 18,
  totalSupply: '1000000000000000000000000000', bytecodeHash: '0xabc0', asOfBlock: '51000000',
});

describe('classifyCollider (mimicry criterion)', () => {
  const OFFICIAL = 'NVIDIA • Robinhood Token';
  it('symbol equal to the ticker and name equal to the bare ticker → impostor', () => {
    expect(classifyCollider('NVDA', 'NVDA', OFFICIAL, 'NVDA')).toBe('impostor');
  });
  it('symbol equal to the ticker and name naming the company or Robinhood → impostor', () => {
    expect(classifyCollider('NVIDIA', 'NVDA', OFFICIAL, 'NVDA')).toBe('impostor');
    expect(classifyCollider(' NVIDIA Robinhood Token ', 'nvda', OFFICIAL, 'NVDA')).toBe('impostor');
    expect(classifyCollider('Circle Internet Group • Robinhoodtoken', 'CRCL', 'Circle Internet Group • Robinhood Token', 'CRCL')).toBe('impostor');
  });
  it('a symbol other than the ticker is never enough, whatever the name says → unknown', () => {
    expect(classifyCollider('NVIDIA AI', 'NVIDIA', OFFICIAL, 'NVDA')).toBe('unknown');
    expect(classifyCollider('Apple', 'Apple', 'Apple • Robinhood Token', 'AAPL')).toBe('unknown');
  });
  it('the ticker with an unrelated name → unknown (manual review may upgrade to unrelated, never automatic)', () => {
    expect(classifyCollider('No Value Degens Ape', 'NVDA', OFFICIAL, 'NVDA')).toBe('unknown');
    expect(classifyCollider('Some Random Token', 'NVDA', OFFICIAL, 'NVDA')).toBe('unknown');
  });
  it('the company name must be a whole word: "Applebee" is not Apple', () => {
    expect(classifyCollider('Applebee', 'AAPL', 'Apple • Robinhood Token', 'AAPL')).toBe('unknown');
  });
  it('a name carrying another tokenized-stock issuer is left to a person → unknown', () => {
    expect(classifyCollider('Hims & Hers Health - Backpack Securities', 'HIMS', 'Hims & Hers Health • Robinhood Token', 'HIMS')).toBe('unknown');
  });
});

describe('buildRecords', () => {
  // NOTE: OFFICIAL/FAKE here are abstract fixture addresses used only to exercise buildRecords'
  // matching/classification mechanics — they do NOT reflect production data (the real seed's
  // official NVDA is 0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC). The real 0x72EAd0 collider
  // scenario is covered separately below, under
  // "buildRecords — forced classification".
  const candidates: Candidate[] = [
    { chainId: 4663, address: OFFICIAL, ticker: 'NVDA', hintOfficial: true, source: 'seed', sourceUrl: 'https://docs.robinhood.com/chain/contracts/', sourceClass: 'catalog' },
    { chainId: 4663, address: FAKE, ticker: 'NVDA', source: 'dune', sourceUrl: 'https://dune.com/x' },
    { chainId: 4663, address: '0x0000000000000000000000000000000000000001', ticker: 'DEAD', source: 'dune', sourceUrl: 'https://dune.com/x' },
  ];
  const factsMap = new Map<string, OnchainFacts>([
    [OFFICIAL.toLowerCase(), facts(OFFICIAL, 'NVIDIA Robinhood Coin')],
    [FAKE.toLowerCase(), facts(FAKE, 'NVDA')],
    // 0x…01 absent — RPC verification failed for it
  ]);
  const out = buildRecords({ candidates, facts: factsMap, treasuries: {}, today: '2026-09-02' });

  it('official seed entry (source_class "catalog") becomes rpc-only, not verified — ' +
     '"verified" requires source_class "docs", and nothing is docs-confirmed yet (the docs.robinhood.com fetch failed)', () => {
    expect(out.records).toHaveLength(1);
    expect(out.records[0]).toMatchObject({
      ticker: 'NVDA', address: OFFICIAL, verification: 'rpc-only',
      emission_mechanism: 'unknown', treasury_addresses: [],
    });
  });
  it('underlying is the neutral ticker itself — no "per issuer docs" claim, since no docs data was ever obtained', () => {
    expect(out.records[0].underlying).toBe('NVDA');
  });
  it('ticker collider goes to impostors with mimics pointing at the official', () => {
    expect(out.impostors).toHaveLength(1);
    expect(out.impostors[0]).toMatchObject({ address: FAKE, classification: 'impostor', mimics: OFFICIAL });
  });
  it('unverifiable candidates land in pending, never in published data', () => {
    expect(out.pending).toHaveLength(1);
    expect(out.pending[0].reason).toContain('verification failed');
  });
});

describe('buildRecords — verification tier from source_class', () => {
  it('a docs-sourced official candidate becomes verified', () => {
    const addr = '0x1111111111111111111111111111111111111a' as const;
    const candidates: Candidate[] = [
      { chainId: 4663, address: addr, ticker: 'FOO', hintOfficial: true, source: 'seed', sourceUrl: 'https://docs.robinhood.com/chain/contracts/', sourceClass: 'docs' },
    ];
    const out = buildRecords({
      candidates, facts: new Map([[addr, facts(addr, 'Foo Robinhood Coin', 'FOO')]]), treasuries: {}, today: '2026-09-02',
    });
    expect(out.records[0]).toMatchObject({ verification: 'verified' });
  });
});

describe('buildRecords — redemption_addresses (separate emission/redemption roles)', () => {
  const addr = '0x4444444444444444444444444444444444444d' as const;
  const treasuryAddr = '0x5555555555555555555555555555555555555e' as const;
  const redemptionAddr = '0x6666666666666666666666666666666666666f' as const;

  it('populates redemption_addresses from the treasuries map entry, disjoint from treasury_addresses', () => {
    const candidates: Candidate[] = [
      { chainId: 4663, address: addr, ticker: 'ROLE', hintOfficial: true, source: 'seed', sourceUrl: 'u', sourceClass: 'catalog' },
    ];
    const out = buildRecords({
      candidates,
      facts: new Map([[addr, facts(addr, 'Role Robinhood Coin', 'ROLE')]]),
      treasuries: {
        [`4663:${addr}`]: {
          treasury_addresses: [treasuryAddr],
          redemption_addresses: [redemptionAddr],
          emission_mechanism: 'treasury',
          evidence: 'test fixture',
        },
      },
      today: '2026-09-09',
    });
    expect(out.records[0]).toMatchObject({
      treasury_addresses: [treasuryAddr],
      redemption_addresses: [redemptionAddr],
    });
  });

  it('defaults to an empty array when the treasuries entry omits redemption_addresses (back-compat with not-yet-migrated entries)', () => {
    const candidates: Candidate[] = [
      { chainId: 4663, address: addr, ticker: 'ROLE', hintOfficial: true, source: 'seed', sourceUrl: 'u', sourceClass: 'catalog' },
    ];
    const out = buildRecords({
      candidates,
      facts: new Map([[addr, facts(addr, 'Role Robinhood Coin', 'ROLE')]]),
      treasuries: { [`4663:${addr}`]: { treasury_addresses: [treasuryAddr], emission_mechanism: 'treasury', evidence: 'test fixture' } },
      today: '2026-09-09',
    });
    expect(out.records[0].redemption_addresses).toEqual([]);
  });

  it('defaults to an empty array when the token has no treasuries entry at all', () => {
    const out = buildRecords({
      candidates: [{ chainId: 4663, address: addr, ticker: 'ROLE', hintOfficial: true, source: 'seed', sourceUrl: 'u', sourceClass: 'catalog' }],
      facts: new Map([[addr, facts(addr, 'Role Robinhood Coin', 'ROLE')]]),
      treasuries: {},
      today: '2026-09-09',
    });
    expect(out.records[0].redemption_addresses).toEqual([]);
  });
});

describe('buildRecords — ticker resolution', () => {
  const addrNoTicker = '0x2222222222222222222222222222222222222b' as const;
  const addrDiscrepancy = '0x3333333333333333333333333333333333333c' as const;

  it('undefined seed ticker resolves from the on-chain symbol', () => {
    const candidates: Candidate[] = [
      { chainId: 4663, address: addrNoTicker, hintOfficial: true, source: 'seed', sourceUrl: 'u', sourceClass: 'catalog' },
    ];
    const out = buildRecords({
      candidates, facts: new Map([[addrNoTicker, facts(addrNoTicker, 'Acme Robinhood Coin', 'ACME')]]),
      treasuries: {}, today: '2026-09-02',
    });
    expect(out.records[0]).toMatchObject({ ticker: 'ACME' });
    expect(out.pending).toHaveLength(0);
  });

  it('a defined seed ticker that disagrees with the on-chain symbol is resolved to the symbol and logged, never silently', () => {
    const candidates: Candidate[] = [
      { chainId: 4663, address: addrDiscrepancy, ticker: 'FOO', hintOfficial: true, source: 'seed', sourceUrl: 'u', sourceClass: 'catalog' },
    ];
    const out = buildRecords({
      candidates, facts: new Map([[addrDiscrepancy, facts(addrDiscrepancy, 'Bar Robinhood Coin', 'BAR')]]),
      treasuries: {}, today: '2026-09-02',
    });
    expect(out.records[0]).toMatchObject({ ticker: 'BAR' });
    expect(out.pending).toHaveLength(1);
    expect(out.pending[0]).toMatchObject({
      address: addrDiscrepancy,
      reason: 'seed ticker FOO != on-chain symbol BAR — resolved to symbol',
    });
  });
});

describe('buildRecords — forced classification', () => {
  // Real production addresses: 0xd0601CE157... is the real official NVDA (seed, hintOfficial: true).
  // 0x72EAd0... is the real ambiguous collider that must be FORCED to 'unknown' rather than run
  // through classifyCollider — even though its on-chain name ("NVIDIA Robinhood Coin") would
  // otherwise trip the brand-word mimicry rule and land it in 'impostor' (proven by the sanity
  // check below).
  const REAL_OFFICIAL_NVDA = '0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC' as const;
  const FORCED_ADDR = '0x72EAd0C700F07B645a8f91badd82be5C545b9D37' as const;
  const FORCED_EVIDENCE =
    'identity unresolved — static 1e9 supply, one-way distributor 0xcbf0e9cc..., absent from 192-catalog, ' +
    'no uiMultiplier; possibly a legacy Robinhood product (see this registry\'s treasuries.json entry for the ' +
    'on-chain evidence and correction rationale); ' +
    'mimicry heuristic deliberately bypassed to avoid mislabeling a possible issuer-origin contract';

  const candidates: Candidate[] = [
    { chainId: 4663, address: REAL_OFFICIAL_NVDA, ticker: 'NVDA', hintOfficial: true, source: 'seed', sourceUrl: 'https://docs.robinhood.com/chain/contracts/', sourceClass: 'catalog' },
    { chainId: 4663, address: FORCED_ADDR, ticker: 'NVDA', hintOfficial: false, source: 'seed', sourceUrl: 'DexScreener search 2026-09-01, audit probes' },
  ];
  const factsMap = new Map<string, OnchainFacts>([
    [REAL_OFFICIAL_NVDA.toLowerCase(), facts(REAL_OFFICIAL_NVDA, 'NVIDIA Robinhood Coin')],
    [FORCED_ADDR.toLowerCase(), facts(FORCED_ADDR, 'NVIDIA Robinhood Coin')],
  ]);

  it('sanity: classifyCollider alone would call this name an impostor of the official NVDA', () => {
    expect(classifyCollider('NVIDIA Robinhood Coin', 'NVDA', 'NVIDIA Robinhood Coin', 'NVDA')).toBe('impostor');
  });

  it("forced classification wins over classifyCollider's mimicry heuristic", () => {
    const out = buildRecords({
      candidates, facts: factsMap, treasuries: {}, today: '2026-09-02',
      forcedClassifications: { [FORCED_ADDR.toLowerCase()]: { classification: 'unknown', evidence: FORCED_EVIDENCE } },
    });
    expect(out.impostors).toHaveLength(1);
    expect(out.impostors[0]).toMatchObject({ address: FORCED_ADDR, classification: 'unknown', evidence: FORCED_EVIDENCE });
    expect(out.impostors[0].mimics).toBeUndefined();
  });
});

describe('buildRecords — disclosed redaction of offensive on-chain names', () => {
  // Mirrors the shape of the real production case (0xca7f5323..., whose live on-chain name()
  // is offensive) WITHOUT reproducing the actual slur in source: the test only needs to prove
  // the mechanism strips WHATEVER name a redact_name-flagged candidate carries, so a synthetic
  // marker stands in for it here. redactName must suppress that name everywhere in the public
  // output while still classifying correctly (classification runs on the real name internally)
  // and still disclosing the address so the ground truth remains independently verifiable.
  const REAL_OFFICIAL_NVDA = '0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC' as const;
  const REDACT_ADDR = '0xca7f5323428Dcdca34A97Ca5c64765DbBf6894e4' as const;
  const SYNTHETIC_OFFENSIVE_NAME = 'SYNTHETIC_OFFENSIVE_PLACEHOLDER_DO_NOT_LEAK';

  const candidates: Candidate[] = [
    { chainId: 4663, address: REAL_OFFICIAL_NVDA, ticker: 'NVDA', hintOfficial: true, source: 'seed', sourceUrl: 'https://docs.robinhood.com/chain/contracts/', sourceClass: 'catalog' },
    { chainId: 4663, address: REDACT_ADDR, ticker: 'nvda', hintOfficial: false, source: 'seed', sourceUrl: 'DexScreener search 2026-09-01, audit probes', redactName: true },
  ];
  const factsMap = new Map<string, OnchainFacts>([
    [REAL_OFFICIAL_NVDA.toLowerCase(), facts(REAL_OFFICIAL_NVDA, 'NVIDIA • Robinhood Token')],
    [REDACT_ADDR.toLowerCase(), facts(REDACT_ADDR, SYNTHETIC_OFFENSIVE_NAME)],
  ]);

  const out = buildRecords({ candidates, facts: factsMap, treasuries: {}, today: '2026-09-02' });

  it('emits the redaction marker instead of the raw name, and a name-free evidence string', () => {
    expect(out.impostors).toHaveLength(1);
    expect(out.impostors[0]).toMatchObject({
      address: REDACT_ADDR,
      name: `[redacted — offensive on-chain name; verify via name() at ${REDACT_ADDR}]`,
      evidence: `on-chain name() redacted (offensive); differs from official "NVIDIA • Robinhood Token" (${REAL_OFFICIAL_NVDA}); verifiable on-chain at ${REDACT_ADDR}`,
    });
  });

  it('never leaks the raw (would-be-offensive) name anywhere in the JSON output', () => {
    const serialized = JSON.stringify(out);
    expect(serialized).not.toContain(SYNTHETIC_OFFENSIVE_NAME);
  });

  it('still classifies correctly — the real (unredacted) name still drives classifyCollider', () => {
    // This declared identity does not equal the ticker and shares no brand word with the
    // official name, so classifyCollider still (correctly) calls it 'unknown', not 'impostor'.
    expect(out.impostors[0].classification).toBe('unknown');
  });
});

describe('mergeSources', () => {
  it('appends a fresh entry to existing history', () => {
    const existing = [{ url: 'https://docs.robinhood.com/chain/contracts/', as_of: '2026-01-01' }];
    const merged = mergeSources(existing, { url: 'https://docs.robinhood.com/chain/contracts/', as_of: '2026-09-11' });
    expect(merged).toEqual([
      { url: 'https://docs.robinhood.com/chain/contracts/', as_of: '2026-01-01' },
      { url: 'https://docs.robinhood.com/chain/contracts/', as_of: '2026-09-11' },
    ]);
  });

  it('does not duplicate a same-day rerun against the same source (identical url+as_of as the last entry)', () => {
    const existing = [{ url: 'https://docs.robinhood.com/chain/contracts/', as_of: '2026-09-11' }];
    const merged = mergeSources(existing, { url: 'https://docs.robinhood.com/chain/contracts/', as_of: '2026-09-11' });
    expect(merged).toEqual(existing);
  });

  it('a different source URL still appends even on the same day', () => {
    const existing = [{ url: 'https://old-source.example/', as_of: '2026-09-11' }];
    const merged = mergeSources(existing, { url: 'https://new-source.example/', as_of: '2026-09-11' });
    expect(merged).toHaveLength(2);
  });
});

describe('findExistingRecord', () => {
  const record = (overrides: Partial<RegistryRecord> = {}): RegistryRecord => ({
    ticker: 'NVDA', name: 'NVIDIA Robinhood Coin', underlying: 'NVDA', issuer: 'robinhood',
    chain_id: 4663, address: '0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC', decimals: 18, standard: 'erc20',
    dividend_mechanism: null, emission_mechanism: 'unknown', treasury_addresses: [], redemption_addresses: [],
    oracle_feed: null, verification: 'rpc-only', status: 'active', first_seen: '2026-01-01',
    sources: [{ url: 'u', as_of: '2026-01-01' }],
    ...overrides,
  });

  it('matches on (chain_id, address) case-insensitively', () => {
    const existing = [record()];
    expect(findExistingRecord(existing, 4663, '0xD0601ce157db5bdc3162bbac2a2c8af5320d9eec')).toBe(existing[0]);
  });

  it('returns undefined when the address is not present', () => {
    expect(findExistingRecord([record()], 4663, '0x0000000000000000000000000000000000000000')).toBeUndefined();
  });

  it('returns undefined when existingRecords is not passed at all', () => {
    expect(findExistingRecord(undefined, 4663, '0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC')).toBeUndefined();
  });
});

describe('buildRecords — merge with existing records, not overwrite', () => {
  const addr = '0x7777777777777777777777777777777777777a' as const;
  const candidates: Candidate[] = [
    { chainId: 4663, address: addr, ticker: 'MERG', hintOfficial: true, source: 'seed', sourceUrl: 'https://docs.robinhood.com/chain/contracts/', sourceClass: 'catalog' },
  ];
  const factsMap = new Map<string, OnchainFacts>([[addr.toLowerCase(), facts(addr, 'Merge Robinhood Coin', 'MERG')]]);

  it('a token already in existingRecords keeps its ORIGINAL first_seen — a full rebuild must not treat it as newly discovered today', () => {
    const existingRecords: RegistryRecord[] = [{
      ticker: 'MERG', name: 'Merge Robinhood Coin', underlying: 'MERG', issuer: 'robinhood',
      chain_id: 4663, address: addr, decimals: 18, standard: 'erc20', dividend_mechanism: null,
      emission_mechanism: 'unknown', treasury_addresses: [], redemption_addresses: [], oracle_feed: null,
      verification: 'rpc-only', status: 'active', first_seen: '2026-01-15',
      sources: [{ url: 'https://docs.robinhood.com/chain/contracts/', as_of: '2026-01-15' }],
    }];

    const out = buildRecords({ candidates, facts: factsMap, treasuries: {}, today: '2026-09-11', existingRecords });
    expect(out.records).toHaveLength(1);
    expect(out.records[0].first_seen).toBe('2026-01-15'); // NOT '2026-09-11' (today) — the bug this fixes
  });

  it('appends a fresh sources entry rather than discarding history', () => {
    const existingRecords: RegistryRecord[] = [{
      ticker: 'MERG', name: 'Merge Robinhood Coin', underlying: 'MERG', issuer: 'robinhood',
      chain_id: 4663, address: addr, decimals: 18, standard: 'erc20', dividend_mechanism: null,
      emission_mechanism: 'unknown', treasury_addresses: [], redemption_addresses: [], oracle_feed: null,
      verification: 'rpc-only', status: 'active', first_seen: '2026-01-15',
      sources: [{ url: 'https://docs.robinhood.com/chain/contracts/', as_of: '2026-01-15' }],
    }];

    const out = buildRecords({ candidates, facts: factsMap, treasuries: {}, today: '2026-09-11', existingRecords });
    expect(out.records[0].sources).toEqual([
      { url: 'https://docs.robinhood.com/chain/contracts/', as_of: '2026-01-15' },
      { url: 'https://docs.robinhood.com/chain/contracts/', as_of: '2026-09-11' },
    ]);
  });

  it('a genuinely new token (no matching existingRecords entry) still gets first_seen/sources stamped with today — unaffected by the fix', () => {
    const out = buildRecords({ candidates, facts: factsMap, treasuries: {}, today: '2026-09-11', existingRecords: [] });
    expect(out.records[0].first_seen).toBe('2026-09-11');
    expect(out.records[0].sources).toEqual([{ url: 'https://docs.robinhood.com/chain/contracts/', as_of: '2026-09-11' }]);
  });

  it('existingRecords entirely omitted preserves the original always-stamp-today behavior (back-compat)', () => {
    const out = buildRecords({ candidates, facts: factsMap, treasuries: {}, today: '2026-09-11' });
    expect(out.records[0].first_seen).toBe('2026-09-11');
    expect(out.records[0].sources).toEqual([{ url: 'https://docs.robinhood.com/chain/contracts/', as_of: '2026-09-11' }]);
  });
});
