import { describe, it, expect } from 'vitest';
import { buildMintersHistory, classifyMintGroups } from '../scripts/minters-history-core.js';
import { validateMintersHistory } from '../api/src/minters-history.js';

const SGOV = '0x92fd6652d0b1ac9e7e1b3d35e1a4c1a9b6d7e0f1';
const BND = '0x2f62fc9fabb470c690f141c28340ed832bb27020';
const ZETA = '0xe674c5c071821f48bb2d12cadb83617eff438f9e';
const DIRECT = '0x00000000000000000000000000000000000000dd';
const TREASURY = '0x00000000000000000000000000000000000000aa';
// An address outside every emission set. (The SGOV replicator contract 0x1364…9c08 played this part until it
// joined the platform emission set on 2026-11-24.)
const PROXY = '0x00000000000000000000000000000000000000ee';
const registry = [
  { address: SGOV, ticker: 'SGOV', emission: 'treasury', treasuries: [TREASURY] },
  { address: BND, ticker: 'BND', emission: 'unknown', treasuries: [] },
  { address: ZETA, ticker: 'ZETA', emission: 'unknown', treasuries: [] },
  { address: DIRECT, ticker: 'DIRECT', emission: 'direct-mint', treasuries: [] },
];
const tx = (n: number) => '0x' + n.toString(16).padStart(64, '0');

describe('classifyMintGroups', () => {
  it('finds the pairs outside the emission set (the platform set for unknown-emission tokens) and every token without one', () => {
    const groups = [
      { token: SGOV, to: TREASURY.toUpperCase().replace('0X', '0x'), mints: 900 },
      { token: SGOV, to: '0xcfaece2151502da2a21d47234ae1f08618a60a94', mints: 50 },
      { token: SGOV, to: PROXY, mints: 7 },
      { token: BND, to: PROXY, mints: 1 },
      { token: ZETA, to: '0xcfaece2151502da2a21d47234ae1f08618a60a94', mints: 3 },
      { token: DIRECT, to: PROXY, mints: 4 },
    ];
    expect(classifyMintGroups(groups, registry)).toEqual({
      outsidePairs: [
        { token: SGOV, to: PROXY },
        { token: BND, to: PROXY },
      ],
      noSet: [DIRECT],
    });
  });
});

describe('the history file', () => {
  const history = () =>
    buildMintersHistory({
      throughBlock: 110_000_000,
      throughTime: '2026-11-09T15:00:00.000Z',
      readAt: '2026-11-09T15:05:00.000Z',
      registry,
      outside: [
        { token: SGOV, tx_hash: tx(2), log_index: 1, block: 104_166_164, to: PROXY, value: '6' },
        { token: SGOV, tx_hash: tx(1), log_index: 4, block: 101_504_011, to: PROXY, value: '5' },
      ],
    });

  it('lists every registry token as read, oldest outside mint first', () => {
    const h = history();
    expect(h.tokens).toEqual([DIRECT, BND, SGOV, ZETA]);
    expect(h.no_emission_set).toEqual([DIRECT]);
    expect(h.outside.map((o) => o.block)).toEqual([101_504_011, 104_166_164]);
    expect(validateMintersHistory(h)).toEqual(h);
  });

  it('the validator refuses a mint after through_block, a short tx hash, an unknown token', () => {
    const h = history();
    expect(() => validateMintersHistory({ ...h, outside: [{ ...h.outside[0], block: 110_000_001 }] })).toThrow(/through_block/);
    expect(() => validateMintersHistory({ ...h, outside: [{ ...h.outside[0], tx_hash: tx(1).slice(0, 64) }] })).toThrow(/tx_hash/);
    expect(() => validateMintersHistory({ ...h, outside: [{ ...h.outside[0], token: '0x' + 'e'.repeat(40) }] })).toThrow(/not in tokens/);
    expect(() => validateMintersHistory({ ...h, through_time: 'yesterday' })).toThrow(/through_time/);
  });
});
