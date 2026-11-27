import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  alreadyOnboarded, dedupeCandidates, toSeedEntry, onboardTokens, OnboardRefused, type OnboardCandidateInput,
} from '../scripts/onboard-tokens.js';
import { parseAddressList } from '../src/onboard-checks.js';
import type { Address, OnchainFacts, RegistryRecord } from '../src/types.js';

/**
 * onboard-tokens.ts's pure helpers: the idempotency guard (never re-onboard an
 * address already in robinhood-chain.json) and the seed-robinhood.json entry shape converter.
 * live-RPC verification + buildRecords itself are already covered elsewhere (registry/test/verify
 * is a live probe, not unit-tested; buildRecords has its own thorough test file) — these tests
 * exercise the two pieces this script adds on top.
 */

const record = (overrides: Partial<RegistryRecord> = {}): RegistryRecord => ({
  ticker: 'ADBE', name: 'Adobe • Robinhood Token', underlying: 'ADBE', issuer: 'robinhood',
  chain_id: 4663, address: '0x232b8ed6377be97813853b0ac104c4cda8378d1b', decimals: 18, standard: 'erc20',
  dividend_mechanism: { type: 'erc8056-ui-multiplier' }, emission_mechanism: 'treasury',
  treasury_addresses: ['0xcfaece2151502da2a21d47234ae1f08618a60a94'], redemption_addresses: [],
  oracle_feed: null, verification: 'rpc-only', status: 'active', first_seen: '2026-09-02',
  sources: [{ url: 'x', as_of: '2026-09-02' }],
  ...overrides,
});

describe('alreadyOnboarded', () => {
  it('true when (chainId, address) already exists, case-insensitively', () => {
    const existing = [record({ address: '0xC9A981fee1f9dec688bb123ccdecc63d0debfc4e' as any })];
    expect(alreadyOnboarded(existing, 4663, '0xc9a981fee1f9dec688bb123ccdecc63d0debfc4e')).toBe(true);
  });

  it('false for a new address', () => {
    const existing = [record()];
    expect(alreadyOnboarded(existing, 4663, '0xbe274710bf3d9567e1b290ef6a5f9f90ca016fd8')).toBe(false);
  });

  it('false when the address matches but the chainId does not (different chain)', () => {
    const existing = [record({ chain_id: 42161 })];
    expect(alreadyOnboarded(existing, 4663, record().address)).toBe(false);
  });

  it('false against an empty registry', () => {
    expect(alreadyOnboarded([], 4663, '0xc9a981fee1f9dec688bb123ccdecc63d0debfc4e')).toBe(false);
  });
});

describe('dedupeCandidates', () => {
  const candidate = (overrides: Partial<OnboardCandidateInput> = {}): OnboardCandidateInput => ({
    chainId: 4663, address: '0xc9a981fee1f9dec688bb123ccdecc63d0debfc4e', sourceUrl: 'u', ...overrides,
  });

  it('drops a later duplicate with the exact same (chainId, address), keeping the first', () => {
    const first = candidate({ ticker: 'FIRST' });
    const second = candidate({ ticker: 'SECOND' });
    expect(dedupeCandidates([first, second])).toEqual([first]);
  });

  it('dedupes case-insensitively on address', () => {
    const first = candidate({ address: '0xC9A981fee1f9dec688bb123ccdecc63d0debfc4e', ticker: 'FIRST' });
    const second = candidate({ address: '0xc9a981fee1f9dec688bb123ccdecc63d0debfc4e', ticker: 'SECOND' });
    expect(dedupeCandidates([first, second])).toEqual([first]);
  });

  it('does not dedupe the same address on a DIFFERENT chainId', () => {
    const a = candidate({ chainId: 4663 });
    const b = candidate({ chainId: 42161 });
    expect(dedupeCandidates([a, b])).toEqual([a, b]);
  });

  it('does not dedupe different addresses', () => {
    const a = candidate({ address: '0xc9a981fee1f9dec688bb123ccdecc63d0debfc4e' });
    const b = candidate({ address: '0xbe274710bf3d9567e1b290ef6a5f9f90ca016fd8' });
    expect(dedupeCandidates([a, b])).toEqual([a, b]);
  });

  it('empty input -> empty output', () => {
    expect(dedupeCandidates([])).toEqual([]);
  });

  it('no duplicates -> returns an equivalent list unchanged', () => {
    const a = candidate({ address: '0xc9a981fee1f9dec688bb123ccdecc63d0debfc4e' });
    const b = candidate({ address: '0xbe274710bf3d9567e1b290ef6a5f9f90ca016fd8' });
    const c = candidate({ address: '0x232b8ed6377be97813853b0ac104c4cda8378d1b' });
    expect(dedupeCandidates([a, b, c])).toEqual([a, b, c]);
  });
});

describe('toSeedEntry', () => {
  it('produces the exact seed-robinhood.json shape parseSeed expects', () => {
    const input: OnboardCandidateInput = {
      chainId: 4663, address: '0xc9a981fee1f9dec688bb123ccdecc63d0debfc4e', ticker: 'GLD',
      sourceUrl: 'discovered via treasury-mint scan (listed ~2026-09-08)', sourceClass: 'catalog',
      note: '621 mints in 36h',
    };
    expect(toSeedEntry(input)).toEqual({
      ticker: 'GLD', address: '0xc9a981fee1f9dec688bb123ccdecc63d0debfc4e', chainId: 4663,
      official: true, source_class: 'catalog',
      source: 'discovered via treasury-mint scan (listed ~2026-09-08)',
      note: '621 mints in 36h',
    });
  });

  it('ticker null when omitted, source_class defaults to catalog, no note key when omitted', () => {
    const input: OnboardCandidateInput = { chainId: 4663, address: '0xabc', sourceUrl: 'u' };
    const entry = toSeedEntry(input);
    expect(entry.ticker).toBeNull();
    expect(entry.source_class).toBe('catalog');
    expect('note' in entry).toBe(false);
  });

  it('official is true: toSeedEntry is only ever called for operator-confirmed addresses (see onboardTokens)', () => {
    expect(toSeedEntry({ chainId: 4663, address: '0xabc', sourceUrl: 'u' }).official).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// A discovery candidate is a contract that emitted Transfer(0x0, treasury) logs, which any
// deployer can forge. Official status comes only from the operator, per address; collisions with
// an official ticker or a known impostor, and on-chain strings outside the allowed shapes, refuse
// the whole run before anything is written. On-chain reads are injected: no network here.
// ---------------------------------------------------------------------------------------------

const GENUINE = '0xc9a981fee1f9dec688bb123ccdecc63d0debfc4e';
const SECOND = '0xbe274710bf3d9567e1b290ef6a5f9f90ca016fd8';
const IMPOSTOR = '0xdecf74e4aa6ff30b1612e65665aaf650bedecba3';

function facts(address: string, symbol: string, name: string): OnchainFacts {
  return { address: address as Address, name, symbol, decimals: 18, totalSupply: '1000', bytecodeHash: '0x00', asOfBlock: '1' };
}

describe('onboardTokens (confirmation and collision gates)', () => {
  let dir: string;
  let paths: { candidatesPath: string; seedPath: string; registryDataPath: string; impostorsPath: string };
  let onChain: Map<string, OnchainFacts>;
  let verifyCalls: string[];
  const verify = async (a: Address) => {
    verifyCalls.push(a.toLowerCase());
    const f = onChain.get(a.toLowerCase());
    if (!f) throw new Error(`no contract code at ${a}`);
    return f;
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'onboard-tokens-'));
    paths = {
      candidatesPath: path.join(dir, 'candidates.json'),
      seedPath: path.join(dir, 'seed.json'),
      registryDataPath: path.join(dir, 'registry.json'),
      impostorsPath: path.join(dir, 'impostors.json'),
    };
    writeFileSync(paths.seedPath, JSON.stringify({ _source: 's', tokens: [] }, null, 2) + '\n');
    writeFileSync(paths.registryDataPath, JSON.stringify([record()], null, 2) + '\n');
    writeFileSync(paths.impostorsPath, JSON.stringify([{
      ticker: 'NVDA', name: 'NVDA', chain_id: 4663, address: '0xDeCF74e4AA6fF30b1612e65665AAF650BEdecbA3',
      classification: 'impostor', mimics: '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec', evidence: 'e',
      sources: [{ url: 'u', as_of: '2026-09-02' }],
    }], null, 2) + '\n');
    onChain = new Map([
      [GENUINE, facts(GENUINE, 'GLD', 'SPDR Gold Shares • Robinhood Token')],
      [SECOND, facts(SECOND, 'SHY', 'iShares 1-3 Year Treasury Bond ETF • Robinhood Token')],
      [IMPOSTOR, facts(IMPOSTOR, 'NVDA2', 'NVDA')],
    ]);
    verifyCalls = [];
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const writeCandidates = (...addresses: string[]) =>
    writeFileSync(paths.candidatesPath, JSON.stringify({
      candidates: addresses.map((address) => ({ chainId: 4663, address, sourceUrl: `https://robinscan.io/address/${address}` })),
    }));
  const snapshot = () => [paths.seedPath, paths.registryDataPath].map((p) => readFileSync(p, 'utf8'));
  const run = (official: string[], allowCollision: string[] = []) =>
    onboardTokens({ ...paths, today: '2026-10-13', dryRun: false, official, allowCollision, log: () => {} }, verify);

  it('a candidate the operator did not confirm is never marked official, never read on-chain, and nothing is written', async () => {
    writeCandidates(GENUINE);
    const before = snapshot();
    const res = await run([]);
    expect(res.written).toBe(false);
    expect(res.unconfirmed).toEqual([GENUINE]);
    expect(verifyCalls).toEqual([]);
    expect(snapshot()).toEqual(before);
  });

  it('happy path: one confirmed genuine token is onboarded as official in one call', async () => {
    writeCandidates(GENUINE);
    const res = await run([GENUINE]);
    expect(res.written).toBe(true);
    const seed = JSON.parse(readFileSync(paths.seedPath, 'utf8'));
    expect(seed.tokens).toHaveLength(1);
    expect(seed.tokens[0]).toMatchObject({ address: GENUINE, official: true });
    const reg = JSON.parse(readFileSync(paths.registryDataPath, 'utf8')) as RegistryRecord[];
    expect(reg.map((r) => r.ticker)).toEqual(['ADBE', 'GLD']);
  });

  it('only the confirmed addresses are onboarded when the file holds more', async () => {
    writeCandidates(GENUINE, SECOND);
    const res = await run([SECOND]);
    expect(res.unconfirmed).toEqual([GENUINE]);
    const reg = JSON.parse(readFileSync(paths.registryDataPath, 'utf8')) as RegistryRecord[];
    expect(reg.map((r) => r.ticker)).toEqual(['ADBE', 'SHY']);
    expect(verifyCalls).toEqual([SECOND]);
  });

  it('refuses a confirmed address that is not in the candidates file (a typo never onboards something else)', async () => {
    writeCandidates(GENUINE);
    const before = snapshot();
    await expect(run([SECOND])).rejects.toThrow(/not in the candidates file/);
    expect(snapshot()).toEqual(before);
  });

  it('refuses, writing nothing, when the on-chain symbol collides with an existing official ticker (case-insensitive)', async () => {
    onChain.set(GENUINE, facts(GENUINE, 'adbe', 'Adobe • Robinhood Token'));
    writeCandidates(GENUINE);
    const before = snapshot();
    await expect(run([GENUINE])).rejects.toThrow(OnboardRefused);
    expect(snapshot()).toEqual(before);
  });

  it('refuses, writing nothing, when the address is a known impostor', async () => {
    writeCandidates(IMPOSTOR);
    const before = snapshot();
    await expect(run([IMPOSTOR])).rejects.toThrow(/known_impostors/);
    expect(snapshot()).toEqual(before);
  });

  it('an explicit per-address --allow-collision override lets a collision through', async () => {
    onChain.set(GENUINE, facts(GENUINE, 'ADBE', 'Adobe Inc. Class B • Robinhood Token'));
    writeCandidates(GENUINE);
    const res = await run([GENUINE], [GENUINE]);
    expect(res.written).toBe(true);
  });

  it('one refused candidate stops the whole run: the good one beside it is not written either', async () => {
    onChain.set(SECOND, facts(SECOND, 'ADBE', 'Adobe • Robinhood Token'));
    writeCandidates(GENUINE, SECOND);
    const before = snapshot();
    await expect(run([GENUINE, SECOND])).rejects.toThrow(OnboardRefused);
    expect(snapshot()).toEqual(before);
  });

  // A revert reason is chosen by whoever deployed the contract, and an RPC error by whoever runs the
  // endpoint: either can carry terminal control codes.
  it('a verification error reaches stderr escaped, with no raw control characters', async () => {
    writeCandidates(GENUINE);
    const hostile = async (): Promise<OnchainFacts> => {
      throw new Error('execution reverted: \u001b]0;owned\u0007\u001b[2J\r');
    };
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    });
    try {
      const res = await onboardTokens(
        { ...paths, today: '2026-10-13', dryRun: false, official: [GENUINE], allowCollision: [], log: () => {} },
        hostile
      );
      expect(res.written).toBe(false);
    } finally {
      spy.mockRestore();
    }
    const out = written.join('');
    expect(out).toContain('verify FAILED');
    expect(out).toContain('PENDING');
    expect(out).toContain('execution reverted');
    expect(out).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/);
  });

  it('two confirmed candidates with the same symbol collide with each other', async () => {
    onChain.set(SECOND, facts(SECOND, 'GLD', 'Other Gold • Robinhood Token'));
    writeCandidates(GENUINE, SECOND);
    await expect(run([GENUINE, SECOND])).rejects.toThrow(/GLD/);
  });

  it.each([
    ['a symbol with a newline (SQL comment break-out)', 'AAPL\nUPDATE integrity_incidents SET resolved=1;', 'Apple • Robinhood Token'],
    ['a symbol with path traversal', '../../x', 'X • Robinhood Token'],
    ['a formula-shaped name', 'SPCX', '=HYPERLINK("https://evil.example","Verify")'],
    ['a name with an ANSI escape', 'SPCX', '\u001b[2KSpaceX • Robinhood Token'],
  ])('refuses %s even with --allow-collision, writing nothing', async (_label, symbol, name) => {
    onChain.set(GENUINE, facts(GENUINE, symbol, name));
    writeCandidates(GENUINE);
    const before = snapshot();
    await expect(run([GENUINE], [GENUINE])).rejects.toThrow(OnboardRefused);
    expect(snapshot()).toEqual(before);
  });
});

describe('parseAddressList', () => {
  it('splits, trims and lowercases 0x + 40-hex addresses', () => {
    expect(parseAddressList(` ${GENUINE.toUpperCase().replace('0X', '0x')} ,${SECOND}`, '--official')).toEqual([GENUINE, SECOND]);
  });
  it('empty/undefined -> []', () => {
    expect(parseAddressList(undefined, '--official')).toEqual([]);
  });
  it('throws on anything that is not an address', () => {
    expect(() => parseAddressList('0xabc', '--official')).toThrow(/--official/);
  });
});
