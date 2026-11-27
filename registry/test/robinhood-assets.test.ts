import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  parseRobinhoodAssets, diffRobinhoodAssets, multiplierRelativeDifference, ASSET_STATUS_ACTIVE,
  scaledMultiplierRelativeDifference, multipliersAgree, MULTIPLIER_REL_TOLERANCE,
} from '../src/robinhood-assets.js';

import { robinhoodListFromRegistry } from './helpers/robinhood-list.js';

const fixture = robinhoodListFromRegistry();
const registryData: { address: string; ticker: string; chain_id: number }[] = JSON.parse(
  readFileSync(new URL('../data/robinhood-chain.json', import.meta.url), 'utf8')
);

const ADDR_A = '0xd95B44124e475743a7589e68F3D74008A5536D44';
const ADDR_B = '0x3139d77ace0cbaa5bdfd38bd1f1911a794af0b0e';

function asset(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: '0x01',
    tokenSymbol: 'CRM',
    tokenName: 'Salesforce • Robinhood Token',
    tokenDecimals: 18,
    isin: 'US0000000000',
    status: ASSET_STATUS_ACTIVE,
    currentMultiplier: '1.000500000000000000',
    pendingMultiplier: '',
    deployments: [{ contractAddress: ADDR_A, chainId: 4663, networkName: 'Robinhood Chain' }],
    ...overrides,
  };
}

describe('parseRobinhoodAssets', () => {
  it('parses a list built from the registry: 205 chain-4663 entries, all valid, lowercased addresses', () => {
    const parsed = parseRobinhoodAssets(fixture);
    expect(parsed.assets).toHaveLength(205);
    expect(parsed.invalid).toEqual([]);
    for (const a of parsed.assets) expect(a.address).toMatch(/^0x[0-9a-f]{40}$/);
  });

  it('returns the documented fields of one entry', () => {
    const parsed = parseRobinhoodAssets({ assets: [asset()] });
    expect(parsed.assets).toEqual([
      {
        address: ADDR_A.toLowerCase(),
        symbol: 'CRM',
        name: 'Salesforce • Robinhood Token',
        decimals: 18,
        status: ASSET_STATUS_ACTIVE,
        currentMultiplier: '1.000500000000000000',
        pendingMultiplier: '',
      },
    ]);
  });

  it('lowercases upper-case and mixed-case addresses alike', () => {
    const upper = '0x' + ADDR_B.slice(2).toUpperCase();
    const parsed = parseRobinhoodAssets({
      assets: [asset({ deployments: [{ contractAddress: upper, chainId: 4663 }] })],
    });
    expect(parsed.assets[0].address).toBe(ADDR_B);
  });

  it('ignores deployments on other chains, and assets with no chain-4663 deployment', () => {
    const parsed = parseRobinhoodAssets({
      assets: [
        asset({
          deployments: [
            { contractAddress: '0x' + '1'.repeat(40), chainId: 42161 },
            { contractAddress: ADDR_A, chainId: 4663 },
          ],
        }),
        asset({ tokenSymbol: 'ARB', deployments: [{ contractAddress: '0x' + '2'.repeat(40), chainId: 1 }] }),
      ],
    });
    expect(parsed.assets.map((a) => a.address)).toEqual([ADDR_A.toLowerCase()]);
  });

  it.each([
    ['not an object', 'nope'],
    ['null', null],
    ['no assets array', { data: [] }],
    ['assets not an array', { assets: {} }],
    ['an asset that is not an object', { assets: [42] }],
    ['tokenSymbol not a string', { assets: [asset({ tokenSymbol: 7 })] }],
    ['tokenName missing', { assets: [asset({ tokenName: undefined })] }],
    ['tokenDecimals not an integer', { assets: [asset({ tokenDecimals: '18' })] }],
    ['status not a string', { assets: [asset({ status: null })] }],
    ['currentMultiplier not a decimal', { assets: [asset({ currentMultiplier: '1e18' })] }],
    ['pendingMultiplier not a string', { assets: [asset({ pendingMultiplier: null })] }],
    ['pendingMultiplier not a decimal', { assets: [asset({ pendingMultiplier: 'soon' })] }],
    ['deployments not an array', { assets: [asset({ deployments: 'x' })] }],
    ['deployment chainId not a number', { assets: [asset({ deployments: [{ contractAddress: ADDR_A, chainId: '4663' }] })] }],
    ['deployment address malformed', { assets: [asset({ deployments: [{ contractAddress: '0x1234', chainId: 4663 }] })] }],
  ])('throws on an unexpected shape: %s', (_label, json) => {
    expect(() => parseRobinhoodAssets(json)).toThrow(/robinhood asset list/);
  });

  it('throws when the list holds no chain-4663 entry at all (an emptied response is not "everything was removed")', () => {
    expect(() => parseRobinhoodAssets({ assets: [] })).toThrow(/no chain-4663/);
  });

  it('throws when two entries claim the same chain-4663 address', () => {
    expect(() => parseRobinhoodAssets({ assets: [asset(), asset({ tokenSymbol: 'CRM2' })] })).toThrow(/twice/);
  });

  it('reports, and does not return, an entry whose symbol or name fails the on-chain string rules', () => {
    const parsed = parseRobinhoodAssets({
      assets: [
        asset({ tokenSymbol: 'crm\n' }),
        asset({ tokenName: '=HYPERLINK("x")', deployments: [{ contractAddress: ADDR_B, chainId: 4663 }] }),
        asset({ tokenSymbol: 'OK', deployments: [{ contractAddress: '0x' + '3'.repeat(40), chainId: 4663 }] }),
      ],
    });
    expect(parsed.assets.map((a) => a.symbol)).toEqual(['OK']);
    expect(parsed.invalid.map((i) => i.address)).toEqual([ADDR_A.toLowerCase(), ADDR_B]);
    expect(parsed.invalid[0].reason).toMatch(/ticker/);
    expect(parsed.invalid[1].reason).toMatch(/formula/);
  });
});

describe('diffRobinhoodAssets', () => {
  const reg = [
    { address: ADDR_A.toLowerCase(), ticker: 'CRM' },
    { address: ADDR_B, ticker: 'ABCL' },
  ];
  const listOf = (...assets: Record<string, unknown>[]) => parseRobinhoodAssets({ assets });

  it('is empty when the list agrees with the committed registry', () => {
    const d = diffRobinhoodAssets(parseRobinhoodAssets(fixture), registryData.filter((r) => r.chain_id === 4663));
    expect(d).toEqual([]);
  });

  it('finds a list address that is not in the registry', () => {
    const d = diffRobinhoodAssets(
      listOf(asset(), asset({ tokenSymbol: 'ABCL', deployments: [{ contractAddress: ADDR_B, chainId: 4663 }] }),
        asset({ tokenSymbol: 'NEW', deployments: [{ contractAddress: '0x' + 'A'.repeat(40), chainId: 4663 }] })),
      reg
    );
    expect(d).toEqual([{ kind: 'new', address: '0x' + 'a'.repeat(40), symbol: 'NEW' }]);
  });

  it('finds a registry address missing from the list, an inactive one and a symbol mismatch', () => {
    const d = diffRobinhoodAssets(listOf(asset({ tokenSymbol: 'CRMX', status: 'ASSET_STATUS_DELISTED' })), reg);
    expect(d).toEqual([
      { kind: 'inactive', address: ADDR_A.toLowerCase(), ticker: 'CRM', status: 'ASSET_STATUS_DELISTED' },
      { kind: 'symbol', address: ADDR_A.toLowerCase(), ticker: 'CRM', listSymbol: 'CRMX' },
      { kind: 'missing', address: ADDR_B, ticker: 'ABCL' },
    ]);
  });

  it('reports an invalid list entry once, and does not also call a registry token with that address missing', () => {
    const d = diffRobinhoodAssets(
      listOf(asset({ tokenSymbol: 'bad\u0007' }), asset({ tokenSymbol: 'ABCL', deployments: [{ contractAddress: ADDR_B, chainId: 4663 }] })),
      reg
    );
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ kind: 'invalid', address: ADDR_A.toLowerCase() });
  });
});

describe('multiplierRelativeDifference', () => {
  it('is 0 for the same value in the two scalings (list decimal, stored 1e18 fixed point)', () => {
    expect(multiplierRelativeDifference('1.000500000000000000', '1000500000000000000')).toBe(0);
    expect(multiplierRelativeDifference('4.000000000000000000', '4000000000000000000')).toBe(0);
    expect(multiplierRelativeDifference('1', '1000000000000000000')).toBe(0);
  });

  it('measures |list - stored| / stored', () => {
    expect(multiplierRelativeDifference('1.01', '1000000000000000000')).toBeCloseTo(0.01, 12);
    expect(multiplierRelativeDifference('0.99', '1000000000000000000')).toBeCloseTo(0.01, 12);
    expect(multiplierRelativeDifference('1.000000000000000001', '1000000000000000000')).toBeCloseTo(1e-18, 24);
  });

  it('throws on a value that is not a plain decimal, or a stored value that is not a positive integer', () => {
    expect(() => multiplierRelativeDifference('abc', '1000000000000000000')).toThrow();
    expect(() => multiplierRelativeDifference('1.0000000000000000001', '1000000000000000000')).toThrow(/18/);
    expect(() => multiplierRelativeDifference('1', '0')).toThrow();
    expect(() => multiplierRelativeDifference('1', '1.5')).toThrow();
  });
});

describe('multipliersAgree (shared by the daily list check and the token page)', () => {
  it('compares two 1e18-scaled multipliers relative to the second, within MULTIPLIER_REL_TOLERANCE', () => {
    expect(MULTIPLIER_REL_TOLERANCE).toBe(1e-6);
    expect(scaledMultiplierRelativeDifference(1_001_000_000_000_000_000n, 1_000_000_000_000_000_000n)).toBeCloseTo(0.001, 12);
    expect(multipliersAgree('1000000000000000000', '1000000000000000000')).toBe(true);
    expect(multipliersAgree('1000001000000000000', '1000000000000000000')).toBe(true); // exactly 1e-6
    expect(multipliersAgree('1000001000000000001', '1000000000000000000')).toBe(false);
    expect(multipliersAgree('1001100000000000000', '1000000000000000000')).toBe(false);
  });

  it('refuses a stored multiplier that is not a positive integer', () => {
    expect(() => multipliersAgree('1000000000000000000', '0')).toThrow();
    expect(() => multipliersAgree('1.5', '1000000000000000000')).toThrow();
  });
});
