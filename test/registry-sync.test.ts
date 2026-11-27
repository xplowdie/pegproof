import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runRegistrySync, SyncRefused, type SyncDeps, type SyncOptions } from '../scripts/registry-sync.js';
import type { Address, OnchainFacts } from '../registry/src/types.js';
import { robinhoodListFromRegistry } from '../registry/test/helpers/robinhood-list.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const FIXTURE = robinhoodListFromRegistry();
const IMPOSTORS = JSON.parse(readFileSync(path.join(ROOT, 'registry/data/known_impostors.json'), 'utf8'));

const NEW_ADDR = '0x' + 'd4'.repeat(20);

function listEntry(address: string, symbol: string, name: string, status = 'ASSET_STATUS_ACTIVE') {
  return {
    id: '0x02', tokenSymbol: symbol, tokenName: name, tokenDecimals: 18, isin: 'US0000000000', status,
    currentMultiplier: '1.000000000000000000', pendingMultiplier: '', logoUrl: 'x', tradingCapabilities: {},
    deployments: [{ contractAddress: address, chainId: 4663, networkName: 'Robinhood Chain', itnEnabled: false, atomicEnabled: false }],
  };
}
const withExtra = (...extra: unknown[]) => ({ assets: [...FIXTURE.assets, ...extra] });

function facts(address: string, symbol: string, name: string, decimals = 18): OnchainFacts {
  return { address: address as Address, name, symbol, decimals, totalSupply: '1000', bytecodeHash: '0xabc', asOfBlock: '123' };
}

let dir: string;
let lines: string[];
let opts: SyncOptions;
const files = ['robinhood-chain.json', 'known_impostors.json'];

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'registry-sync-'));
  for (const f of files) copyFileSync(path.join(ROOT, 'registry/data', f), path.join(dir, f));
  copyFileSync(path.join(ROOT, 'registry/sources/seed-robinhood.json'), path.join(dir, 'seed-robinhood.json'));
  lines = [];
  opts = {
    dryRun: false,
    registryDataPath: path.join(dir, 'robinhood-chain.json'),
    seedPath: path.join(dir, 'seed-robinhood.json'),
    impostorsPath: path.join(dir, 'known_impostors.json'),
    today: '2026-10-13',
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const snapshot = () => [opts.registryDataPath, opts.seedPath, opts.impostorsPath].map((p) => readFileSync(p, 'utf8'));

function deps(list: unknown, verifyImpl?: (a: Address) => Promise<OnchainFacts>): SyncDeps & {
  verify: ReturnType<typeof vi.fn>; regenerate: ReturnType<typeof vi.fn>;
} {
  return {
    fetchList: async () => list,
    verify: vi.fn(verifyImpl ?? (async (a: Address) => { throw new Error(`unexpected on-chain read of ${a}`); })),
    regenerate: vi.fn(async () => {}),
    log: (l: string) => lines.push(l),
  };
}

describe('runRegistrySync', () => {
  it('is a no-op against the saved official list: no on-chain reads, no writes, no regeneration', async () => {
    const before = snapshot();
    const d = deps(FIXTURE);
    const result = await runRegistrySync(opts, d);
    expect(result.onboarded).toEqual([]);
    expect(result.findings).toEqual([]);
    expect(d.verify).not.toHaveBeenCalled();
    expect(d.regenerate).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
    expect(lines.join('\n')).toMatch(/in agreement/);
  });

  it('onboards a new official token from the list as official, then regenerates the outputs', async () => {
    const d = deps(withExtra(listEntry(NEW_ADDR.toUpperCase().replace('0X', '0x'), 'NEWT', 'Newco • Robinhood Token')),
      async (a) => facts(a, 'NEWT', 'Newco • Robinhood Token'));
    const result = await runRegistrySync(opts, d);

    expect(result.onboarded).toEqual([NEW_ADDR]);
    expect(d.verify).toHaveBeenCalledTimes(1);
    expect(d.regenerate).toHaveBeenCalledTimes(1);
    const registry = JSON.parse(readFileSync(opts.registryDataPath, 'utf8'));
    const rec = registry.find((r: any) => r.address.toLowerCase() === NEW_ADDR);
    expect(rec).toMatchObject({ ticker: 'NEWT', name: 'Newco • Robinhood Token', chain_id: 4663, status: 'active', first_seen: '2026-10-13' });
    expect(rec.sources[0].url).toBe('https://api.robinhood.com/rhj/assets');
    const seed = JSON.parse(readFileSync(opts.seedPath, 'utf8'));
    expect(seed.tokens.some((t: any) => t.address.toLowerCase() === NEW_ADDR && t.official === true)).toBe(true);
    const out = lines.join('\n');
    expect(out).toMatch(/npm test/);
    expect(out).toMatch(/deploy/);
  });

  it('--dry-run prints the diff and touches nothing, not even the chain', async () => {
    const before = snapshot();
    const d = deps(withExtra(listEntry(NEW_ADDR, 'NEWT', 'Newco • Robinhood Token')));
    const result = await runRegistrySync({ ...opts, dryRun: true }, d);
    expect(result.onboarded).toEqual([]);
    expect(result.findings).toEqual([{ kind: 'new', address: NEW_ADDR, symbol: 'NEWT' }]);
    expect(d.verify).not.toHaveBeenCalled();
    expect(d.regenerate).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
    expect(lines.join('\n')).toMatch(new RegExp(`NEWT ${NEW_ADDR}`));
  });

  it('prints, and never changes, removed, inactive and renamed tokens', async () => {
    const before = snapshot();
    const [first, second, third, ...rest] = FIXTURE.assets;
    const list = {
      assets: [
        { ...first, status: 'ASSET_STATUS_DELISTED' },
        { ...second, tokenSymbol: 'ZZZZ' },
        ...rest, // `third` dropped
      ],
    };
    const d = deps(list);
    const result = await runRegistrySync(opts, d);
    expect(result.findings.map((f) => f.kind).sort()).toEqual(['inactive', 'missing', 'symbol']);
    expect(d.regenerate).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
    const out = lines.join('\n');
    expect(out).toMatch(/ASSET_STATUS_DELISTED/);
    expect(out).toMatch(/ZZZZ/);
    expect(out).toMatch(new RegExp(third.deployments[0].contractAddress.toLowerCase()));
    expect(out).toMatch(/by hand/);
  });

  describe('refusals (nothing written, nothing regenerated)', () => {
    it('the on-chain symbol differs from the list symbol', async () => {
      const before = snapshot();
      const d = deps(withExtra(listEntry(NEW_ADDR, 'NEWT', 'Newco • Robinhood Token')), async (a) => facts(a, 'OTHER', 'Newco • Robinhood Token'));
      await expect(runRegistrySync(opts, d)).rejects.toThrow(SyncRefused);
      await expect(runRegistrySync(opts, d)).rejects.toThrow(/on-chain symbol "OTHER"/);
      expect(d.regenerate).not.toHaveBeenCalled();
      expect(snapshot()).toEqual(before);
    });

    it('the on-chain decimals differ from the list', async () => {
      const before = snapshot();
      const d = deps(withExtra(listEntry(NEW_ADDR, 'NEWT', 'Newco • Robinhood Token')), async (a) => facts(a, 'NEWT', 'Newco • Robinhood Token', 6));
      await expect(runRegistrySync(opts, d)).rejects.toThrow(/decimals/);
      expect(snapshot()).toEqual(before);
    });

    it('the symbol collides with an existing official ticker', async () => {
      const before = snapshot();
      const taken = FIXTURE.assets[0].tokenSymbol;
      const d = deps(withExtra(listEntry(NEW_ADDR, taken, 'Copy • Robinhood Token')), async (a) => facts(a, taken, 'Copy • Robinhood Token'));
      await expect(runRegistrySync(opts, d)).rejects.toThrow(/collides with official ticker/);
      expect(d.regenerate).not.toHaveBeenCalled();
      expect(snapshot()).toEqual(before);
    });

    it('the address is a known impostor', async () => {
      const before = snapshot();
      const imp = IMPOSTORS.find((i: any) => /^[A-Z0-9][A-Z0-9.-]{0,15}$/.test(i.ticker));
      const addr = imp.address.toLowerCase();
      const d = deps(withExtra(listEntry(addr, 'IMPX', 'Impostor • Robinhood Token')), async (a) => facts(a, 'IMPX', 'Impostor • Robinhood Token'));
      await expect(runRegistrySync(opts, d)).rejects.toThrow(/known_impostors/);
      expect(snapshot()).toEqual(before);
    });

    it('the on-chain read fails', async () => {
      const before = snapshot();
      const d = deps(withExtra(listEntry(NEW_ADDR, 'NEWT', 'Newco • Robinhood Token')), async () => { throw new Error('rpc down'); });
      await expect(runRegistrySync(opts, d)).rejects.toThrow(/rpc down/);
      expect(snapshot()).toEqual(before);
    });

    it('an unexpected list shape (fails closed before anything else)', async () => {
      const d = deps({ data: [] });
      await expect(runRegistrySync(opts, d)).rejects.toThrow(/robinhood asset list/);
      expect(d.verify).not.toHaveBeenCalled();
    });
  });

  it('reports a list entry failing the string rules and never onboards it', async () => {
    const before = snapshot();
    const d = deps(withExtra(listEntry(NEW_ADDR, 'bad\nsym', 'Bad • Robinhood Token')));
    const result = await runRegistrySync(opts, d);
    expect(result.onboarded).toEqual([]);
    expect(result.findings).toEqual([expect.objectContaining({ kind: 'invalid', address: NEW_ADDR })]);
    expect(d.verify).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
    expect(lines.join('\n')).not.toContain('bad\nsym');
  });

  it('does not onboard a new address the list itself marks inactive', async () => {
    const before = snapshot();
    const d = deps(withExtra(listEntry(NEW_ADDR, 'NEWT', 'Newco • Robinhood Token', 'ASSET_STATUS_PENDING')));
    const result = await runRegistrySync(opts, d);
    expect(result.onboarded).toEqual([]);
    expect(d.verify).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
    expect(lines.join('\n')).toMatch(/ASSET_STATUS_PENDING/);
  });
});
