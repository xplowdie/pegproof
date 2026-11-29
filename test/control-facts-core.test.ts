import { describe, it, expect } from 'vitest';
import {
  answerFrom,
  EIP1967,
  FREEZE_SIGNATURES,
  freezeFunctions,
  groupByImplementation,
  holderKind,
  holderWords,
  proxyUpgrader,
  allAnswered,
  assertReachedHead,
  bstocksToken,
  codeReplacements,
  usedSince,
  ROLE_GRANTED,
  ROLE_REVOKED,
  roleEventOf,
  roleHolders,
  slotAddress,
  policiesInUse,
} from '../scripts/control-facts-core.js';
import { POLICY_SCOPE_NAMES } from '../b20/src/core/abi.js';

const A = '0x' + 'a'.repeat(40);
const B = '0x' + 'b'.repeat(40);

describe('control reads, the pure part', () => {
  it('the EIP-1967 slots and the freeze signatures are the agreed ones', () => {
    expect(EIP1967.implementation).toBe('0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc');
    expect(EIP1967.admin).toBe('0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103');
    expect(EIP1967.beacon).toBe('0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50');
    expect(FREEZE_SIGNATURES).toEqual([
      'pause()', 'unpause()', 'freeze(address)', 'unfreeze(address)', 'blacklist(address)', 'addToBlacklist(address)',
      'addToBlocklist(address)', 'setBlocklisted(address,bool)', 'seize(address,uint256)', 'forceTransfer(address,address,uint256)', 'forceBurn(address,uint256)',
    ]);
  });

  it('slotAddress reads the last 20 bytes and treats zero as none', () => {
    expect(slotAddress(`0x000000000000000000000000${'a'.repeat(40)}`)).toBe(A);
    expect(slotAddress(`0x${'0'.repeat(64)}`)).toBeNull();
    expect(slotAddress('0x')).toBeNull();
  });

  it('tokens group by implementation, non-proxies under none', () => {
    const g = groupByImplementation([
      { address: '0x1', implementation: A },
      { address: '0x2', implementation: A.toUpperCase().replace('0X', '0x') },
      { address: '0x3', implementation: null },
    ]);
    expect([...g.entries()]).toEqual([[A, ['0x1', '0x2']], ['none', ['0x3']]]);
  });

  it('freezeFunctions finds pause() in bytecode containing 0x638456cb59', () => {
    expect(freezeFunctions('0x6080604052638456cb5914')).toEqual(['pause()']);
    expect(freezeFunctions('0x6080604052')).toEqual([]);
  });

  it('an EOA, a 2-of-3 Safe, a 48 h timelock, and an unknown contract', () => {
    expect(holderKind({ code: '0x', threshold: null, minDelay: null })).toEqual({ kind: 'eoa', threshold: null, delay_s: null });
    expect(holderKind({ code: '0x60806040', threshold: 2, minDelay: null })).toEqual({ kind: 'multisig', threshold: 2, delay_s: null });
    expect(holderKind({ code: '0x60806040', threshold: null, minDelay: 172_800 })).toEqual({ kind: 'timelock', threshold: null, delay_s: 172_800 });
    expect(holderKind({ code: '0x60806040', threshold: null, minDelay: null })).toEqual({ kind: 'unknown', threshold: null, delay_s: null });
  });

  it('role history replays grants and revokes in order', () => {
    const m = roleHolders([
      { role: 'MINTER', account: B, granted: true, block: 20, logIndex: 0 },
      { role: 'MINTER', account: A, granted: true, block: 10, logIndex: 1 },
      { role: 'MINTER', account: A, granted: false, block: 30, logIndex: 0 },
      { role: 'ADMIN', account: A, granted: true, block: 10, logIndex: 0 },
    ]);
    expect(m.get('MINTER')).toEqual([B]);
    expect(m.get('ADMIN')).toEqual([A]);
  });

  it('answerFrom refuses a reading without a source', () => {
    const src = [{ url: 'https://etherscan.io/address/' + A, read_on: '2026-11-11', chain_id: 1, contract: A, block: 1 }];
    expect(answerFrom({ possible: true, holders: [], limit: null, text: 'x', summary: 'x', sources: src })).toMatchObject({ possible: true, text: 'x', sources: src });
    expect(() => answerFrom({ possible: true, holders: [], limit: null, text: 'x', summary: 'x', sources: [] })).toThrow(/source/);
    expect(answerFrom({ possible: null, holders: [], limit: null, text: 'not read yet', summary: 'not read yet', sources: [] }).possible).toBeNull();
  });

  const UPGRADER = '0x189ab7a9244df0848122154315af71fe140f3db0fe014031783b0946b8c9d2e3';
  const ADMIN = '0x' + '0'.repeat(64);
  const MINTER = '0x9f2df0fed2c77648de5860a4cc508cd0818c85b8b8a1ab4ceeef8d981c8956a6';
  /** A UUPS proxy's set-up as its role events show it: admin and upgrader to one key each, a minter, and a key granted then revoked. */
  const setUp = (upgrader: string, admin: string) => [
    { role: ADMIN, account: admin, granted: true, block: 70_100_000, logIndex: 0 },
    { role: UPGRADER, account: upgrader, granted: true, block: 70_100_000, logIndex: 1 },
    { role: MINTER, account: A, granted: true, block: 70_100_000, logIndex: 2 },
    { role: UPGRADER, account: B, granted: true, block: 70_200_000, logIndex: 0 },
    { role: UPGRADER, account: B, granted: false, block: 70_300_000, logIndex: 0 },
  ];

  it("a role-holding proxy's upgrader and admin, replayed from its own role events", () => {
    expect(proxyUpgrader(setUp('0xe114ba87ce4a236ab526a198a7db07edc71e721e', '0x862b9f2cdfb3ce0fcc03d14d7ac3d39659bccb53'))).toEqual({
      upgrader: ['0xe114ba87ce4a236ab526a198a7db07edc71e721e'],
      admin: ['0x862b9f2cdfb3ce0fcc03d14d7ac3d39659bccb53'],
    });
    expect(proxyUpgrader(setUp('0x0285cb981d1b292793b618d50683aaf11e7d7a59', '0x5582a37d54917dc86f9bc47e3d2cfb5eced4944e'))).toEqual({
      upgrader: ['0x0285cb981d1b292793b618d50683aaf11e7d7a59'],
      admin: ['0x5582a37d54917dc86f9bc47e3d2cfb5eced4944e'],
    });
    expect(proxyUpgrader([])).toEqual({ upgrader: [], admin: [] });
  });

  it('a holder in words: a contract whose code one key can replace at once names both', () => {
    const contract = { address: '0x13643b89b19245201b29d556edde5cf18f749c08', chain_id: 4663, role: 'MINTER_ROLE', kind: 'unknown' as const, threshold: null, delay_s: null };
    expect(holderWords(contract)).toBe('a contract not read yet (0x1364…9c08)');
    const proxy = { ...contract, upgrader: { address: '0xe114ba87ce4a236ab526a198a7db07edc71e721e', kind: 'eoa' as const, admin: '0x862b9f2cdfb3ce0fcc03d14d7ac3d39659bccb53' } };
    expect(holderWords(proxy)).toBe('a contract (0x1364…9c08) whose code one key can replace at once (0xe114…721e)');
    expect(holderWords({ ...proxy, upgrader: { ...proxy.upgrader, kind: 'multisig' as const } })).toBe('a contract (0x1364…9c08) whose code a multisig can replace at once (0xe114…721e)');
    expect(holderWords({ ...proxy, upgrader: { ...proxy.upgrader, kind: 'timelock' as const } })).toBe('a contract (0x1364…9c08) whose code a timelock can replace after its delay (0xe114…721e)');
    expect(holderWords({ ...contract, kind: 'eoa' })).toBe('one key (0x1364…9c08)');
  });

  it('a role log as fetchLogs gives it (block, logIndex, topics): the replay keeps chain order, so a revoked admin is gone', () => {
    const pad = (a: string) => '0x' + a.slice(2).padStart(64, '0');
    const log = (t0: string, role: string, account: string, block: number, logIndex: number) => ({ block, logIndex, topics: [t0, role, pad(account), pad(B)] });
    const grant = log(ROLE_GRANTED, ADMIN, '0x3e50d0f647489203141a3a2f981a710373ef7f96', 81_887_440, 3);
    const revoke = log(ROLE_REVOKED, ADMIN, '0x3e50d0f647489203141a3a2f981a710373ef7f96', 82_805_161, 1);
    const other = log(ROLE_GRANTED, ADMIN, '0x862b9f2cdfb3ce0fcc03d14d7ac3d39659bccb53', 82_791_640, 0);
    expect(roleEventOf(revoke)).toEqual({ role: ADMIN, account: '0x3e50d0f647489203141a3a2f981a710373ef7f96', granted: false, block: 82_805_161, logIndex: 1 });
    // Pages may come in any order: the replay sorts by block and log index.
    expect(proxyUpgrader([revoke, other, grant].map(roleEventOf)).admin).toEqual(['0x862b9f2cdfb3ce0fcc03d14d7ac3d39659bccb53']);
    expect(() => roleEventOf({ block: Number.NaN, logIndex: 0, topics: grant.topics })).toThrow(/block/);
  });

  it("a contract found on bStocks' beacon counts as a bStocks token when its symbol is a ticker with the B suffix and it is not a test token", () => {
    expect(bstocksToken({ symbol: 'TSLAB', name: 'Tesla, Inc. ' })).toBe(true);
    expect(bstocksToken({ symbol: 'BRK.BB', name: 'Berkshire Hathaway Inc. Class B' })).toBe(true);
    expect(bstocksToken({ symbol: 'TEST1B', name: 'test' })).toBe(false);
    expect(bstocksToken({ symbol: 'TSLA', name: 'Tesla, Inc.' })).toBe(false);
    expect(bstocksToken({ symbol: null, name: null })).toBe(false);
  });

  describe('a dated record of use (--use)', () => {
    const I1 = '0x' + '1'.repeat(40), I2 = '0x' + '2'.repeat(40), I3 = '0x' + '3'.repeat(40);
    const up = (contract: string, implementation: string, block: number, time: string) => ({ contract, implementation, block, logIndex: 0, time });
    // A proxy's first Upgraded is its deployment; one new implementation rolled out to many tokens is one replacement.
    const events = [
      up(A, I1, 10, '2025-07-01T10:00:00Z'),
      up(B, I1, 11, '2025-07-02T10:00:00Z'),
      up(A, I2, 20, '2026-03-04T10:00:00Z'),
      up(B, I2, 21, '2026-03-05T10:00:00Z'),
      up(B, I2, 22, '2026-03-06T10:00:00Z'),
    ];

    it('Upgraded events on 2 implementations: deployments are not replacements, a rollout is one', () => {
      expect(codeReplacements(events)).toEqual({ replacements: 1, contracts: 2, since: '2025-07-01T10:00:00Z', last: '2026-03-05T10:00:00Z' });
      expect(codeReplacements([...events, up(A, I3, 30, '2026-11-03T10:00:00Z')])).toEqual({ replacements: 2, contracts: 2, since: '2025-07-01T10:00:00Z', last: '2026-11-03T10:00:00Z' });
      expect(codeReplacements(events.slice(0, 2))).toEqual({ replacements: 0, contracts: 0, since: '2025-07-01T10:00:00Z', last: null });
      expect(codeReplacements([])).toEqual({ replacements: 0, contracts: 0, since: null, last: null });
    });

    it('in words: "Code replaced {n} times since {date}, on {m} tokens; last on {date}." and "never since"', () => {
      const r = codeReplacements([...events, up(A, I3, 30, '2026-11-03T10:00:00Z')]);
      expect(usedSince('Code replaced', r.replacements, r.since, r.last, r.contracts > 1 ? `on ${r.contracts} tokens` : null)).toBe('Code replaced 2 times since 1 July 2025, on 2 tokens; last on 3 November 2026.');
      expect(usedSince('Code replaced', 1, '2025-07-01T10:00:00Z', '2026-03-05T10:00:00Z', null)).toBe('Code replaced once since 1 July 2025; last on 5 March 2026.');
      expect(usedSince('Code replaced', 0, '2025-07-01T10:00:00Z', null, null)).toBe('Code replaced: never since 1 July 2025.');
      expect(usedSince('Roles on the token manager changed', 12, '2025-09-03T00:00:00Z', '2026-10-20T00:00:00Z', null)).toBe('Roles on the token manager changed 12 times since 3 September 2025; last on 20 October 2026.');
    });
  });

  it('fix pass: a paged read that stopped before the head stops the pass instead of publishing part of it', () => {
    expect(() => assertReachedHead('role events of 0x1364', 82_000_000, 117_600_000)).toThrow(/stopped at block 82,000,000 before block 117,600,000/);
    expect(() => assertReachedHead('role events of 0x1364', 117_600_001, 117_600_000)).not.toThrow();
  });

  it('fix pass: a multicall answers every call, or the pass stops and says how many did not', () => {
    expect(allAnswered('bStocks symbol', [{ status: 'success', result: 'TSLAB' }, { status: 'success', result: 'NVDAB' }])).toEqual(['TSLAB', 'NVDAB']);
    expect(() => allAnswered('bStocks symbol', [{ status: 'success', result: 'TSLAB' }, { status: 'failure' }])).toThrow(/bStocks symbol: 1 of 2 calls did not answer/);
  });
});

describe('the policies Coinbase\'s tokens check', () => {
  it('the six policy scopes by their keccak ids', () => {
    expect(Object.keys(POLICY_SCOPE_NAMES)).toHaveLength(6);
    expect(POLICY_SCOPE_NAMES['0xb81736c875ab819dd97f59f2a6542cfb731ad52b4ae15a6f24df2fb02b0327f5']).toBe('TRANSFER_SENDER_POLICY');
    expect(POLICY_SCOPE_NAMES['0xedb5da348cfb67af08746d3afd1be81034b50d5c8576f31aff688f39dfd540ed']).toBe('SEIZE_EXEMPT_POLICY');
  });

  it('policies in use: the latest PolicyUpdated per token and scope wins', () => {
    const S = '0xb81736c875ab819dd97f59f2a6542cfb731ad52b4ae15a6f24df2fb02b0327f5';
    const inUse = policiesInUse([
      { token: B, scope: S, newPolicyId: '5', block: 1, logIndex: 0 },
      { token: A, scope: S, newPolicyId: '5', block: 2, logIndex: 0 },
      { token: A, scope: S, newPolicyId: '129', block: 1, logIndex: 0 },
    ]);
    expect([...inUse.get(S)!]).toEqual([['5', [A, B]]]);
  });
});
