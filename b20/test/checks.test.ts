import { describe, it, expect } from 'vitest';
import { ROLE_IDS } from '../src/core/abi.js';
import { adminCheck, allowanceCheck, mintPathCheck, multiplierCheck, rolesCheck, supplyCheck } from '../src/core/checks.js';
import { bracketOf } from '../src/core/brackets.js';
import type { ArgValue, B20EventName, DecodedLog } from '../src/core/types.js';

const ZERO = '0x0000000000000000000000000000000000000000';
const TOKEN = '0xb20000000000000000000078ee7ce2fe4908108c';
const MANAGER = '0xd1ca4dacdf3231011d175351f1f02d15c7c5664c';
const POLICY = '0x8453000000000000000000000000000000000002';
const A = '0x000000000000000000000000000000000000000a';
const B = '0x000000000000000000000000000000000000000b';
const CALLER = '0x06fb2c28169d9f82d32339bc652b66558fababa8';

let seq = 0;
function log(event: B20EventName, args: Record<string, ArgValue>, o: Partial<DecodedLog> = {}): DecodedLog {
  seq++;
  return {
    block: o.block ?? seq,
    blockTime: o.blockTime ?? 1_790_000_000 + seq,
    txHash: o.txHash ?? `0x${seq.toString(16).padStart(64, '0')}`,
    logIndex: o.logIndex ?? 0,
    address: o.address ?? TOKEN,
    event,
    args,
    txFrom: o.txFrom ?? null,
    txTo: o.txTo ?? null,
  };
}
const mint = (to: string, amount: string, o: Partial<DecodedLog> = {}) => log('Transfer', { from: ZERO, to, amount }, o);
const burn = (from: string, amount: string, o: Partial<DecodedLog> = {}) => log('Transfer', { from, to: ZERO, amount }, o);
const created = (to: string, amount: string, o: Partial<DecodedLog> = {}) =>
  log('Created', { token: TOKEN, to, amount, mintId: 'm' }, { address: MANAGER, txFrom: CALLER, txTo: MANAGER, ...o });

describe('supplyCheck', () => {
  it('supply matches when minted minus burned equals totalSupply', () => {
    const logs = [mint(A, '100', { block: 10 }), mint(B, '50', { block: 11 }), burn(A, '30', { block: 12 }), mint(A, '999', { block: 50 })];
    expect(supplyCheck(logs, '120', 20)).toEqual({ status: 'match', minted: '150', burned: '30', net: '120', total_supply: '120', diff: '0', at_block: 20 });
    expect(supplyCheck(logs, '121', 20)).toMatchObject({ status: 'mismatch', diff: '-1' });
  });

  it('counts only mints and burns, not transfers between holders', () => {
    const logs = [mint(A, '100'), log('Transfer', { from: A, to: B, amount: '40' })];
    expect(supplyCheck(logs, '100', 1_000_000)).toMatchObject({ status: 'match', minted: '100', burned: '0' });
  });
});

describe('mintPathCheck', () => {
  it('a mint without Created is listed', () => {
    const t1 = { txHash: '0x' + 'a1'.repeat(32) };
    const t2 = { txHash: '0x' + 'a2'.repeat(32), block: 77 };
    const r = mintPathCheck([mint(A, '100', t1), mint(B, '5', t2)], [created(A, '100', t1)]);
    expect(r).toEqual({ mints: 2, with_created: 1, without_created: [{ tx_hash: t2.txHash, to: B, amount: '5', block: 77 }] });
  });

  it('two identical mints in one transaction each match one Created', () => {
    const t = { txHash: '0x' + 'b1'.repeat(32) };
    expect(mintPathCheck([mint(A, '7', t), mint(A, '7', t)], [created(A, '7', t), created(A, '7', t)]).without_created).toEqual([]);
    expect(mintPathCheck([mint(A, '7', t), mint(A, '7', t)], [created(A, '7', t)]).without_created).toHaveLength(1);
  });

  it("ignores another token's Created", () => {
    const t = { txHash: '0x' + 'c1'.repeat(32) };
    const other = log('Created', { token: '0xb2000000000000000000000000000000000000ff', to: A, amount: '1', mintId: '' }, { address: MANAGER, ...t });
    expect(mintPathCheck([mint(A, '1', t)], [other]).with_created).toBe(0);
  });
});

describe('allowanceCheck', () => {
  it('the refill allows twice the configured amount per window', () => {
    const day = 86_400;
    const t0 = 1_790_000_000;
    const logs = [
      log('CallerConfigured', { token: TOKEN, caller: CALLER, amount: '1550000000000', interval: String(day) }, { address: MANAGER, block: 5, blockTime: t0 }),
      created(A, '1000000000000', { blockTime: t0 + 100 }),
      created(A, '1000000000000', { blockTime: t0 + day - 10 }),
      created(A, '500000000000', { blockTime: t0 + day + 5000 }),
      log('CallerRemoved', { token: TOKEN, caller: CALLER }, { address: MANAGER, block: 9, blockTime: t0 + 3 * day }),
    ];
    const r = allowanceCheck(logs, TOKEN);
    expect(r.callers).toHaveLength(1);
    expect(r.callers[0]).toMatchObject({
      caller: CALLER,
      amount: '1550000000000',
      interval_s: day,
      max_per_window: '3100000000000',
      configured_block: 5,
      removed: true,
      observed_max_window: '2000000000000',
      created_count: 3,
    });
    expect(r.history.map((h) => h.event)).toEqual(['CallerConfigured', 'CallerRemoved']);
  });

  it("attributes a Created to 'unknown' when its transaction did not call the supply manager", () => {
    const logs = [
      log('CallerConfigured', { token: TOKEN, caller: CALLER, amount: '10', interval: '86400' }, { address: MANAGER }),
      created(A, '3', { txFrom: B, txTo: '0x00000000000000000000000000000000000000cc' }),
    ];
    const r = allowanceCheck(logs, TOKEN);
    expect(r.callers.find((c) => c.caller === CALLER)?.created_count).toBe(0);
    expect(r.callers.find((c) => c.caller === 'unknown')?.created_count).toBe(1);
  });
});

describe('rolesCheck', () => {
  it('role holders are rebuilt from grants and revokes', () => {
    const odd = '0x' + '99'.repeat(32);
    const r = rolesCheck([
      log('RoleGranted', { role: ROLE_IDS.MINT_ROLE, account: A, sender: B }),
      log('RoleGranted', { role: ROLE_IDS.MINT_ROLE, account: B, sender: B }),
      log('RoleRevoked', { role: ROLE_IDS.MINT_ROLE, account: A, sender: B }),
      log('RoleGranted', { role: odd, account: A, sender: B }),
    ]);
    expect(r.holders.MINT_ROLE).toEqual([B]);
    expect(r.holders[odd]).toEqual([A]);
    expect(r.changes.map((c) => [c.event, c.role, c.account])).toEqual([
      ['RoleGranted', 'MINT_ROLE', A],
      ['RoleGranted', 'MINT_ROLE', B],
      ['RoleRevoked', 'MINT_ROLE', A],
      ['RoleGranted', odd, A],
    ]);
  });
});

describe('multiplier and announcements', () => {
  const state = { ui_multiplier: '1000000000000000000', new_ui_multiplier: '1000000000000000000', effective_at: 0, block_time: 1_790_000_000 };

  it('a multiplier update inside an announcement bracket carries it, one outside does not', () => {
    const tx = { txHash: '0x' + 'd1'.repeat(32), block: 30 };
    const open = log('Announcement', { caller: A, id: 'x', description: 'dividend', uri: 'https://example.com/x' }, { ...tx, logIndex: 1 });
    const upd = log('UIMultiplierUpdated', { oldMultiplier: '1000000000000000000', newMultiplier: '1001000000000000000', effectiveAtTimestamp: '1789999000' }, { ...tx, logIndex: 2, blockTime: 1_790_000_000 });
    const close = log('EndAnnouncement', { id: 'x' }, { ...tx, logIndex: 3 });
    expect(bracketOf(upd, [open, upd, close])).toEqual({ id: 'x', description: 'dividend', uri: 'https://example.com/x' });

    const lone = log('MultiplierUpdated', { multiplier: '1002000000000000000' }, { txHash: '0x' + 'd2'.repeat(32), block: 31, logIndex: 0 });
    const r = multiplierCheck([open, upd, close, lone], state);
    expect(r.updates.map((u) => [u.kind, u.new, u.announcement?.id ?? null])).toEqual([
      ['instant', '1002000000000000000', null],
      ['instant', '1001000000000000000', 'x'],
    ]);

    const wrongClose = log('EndAnnouncement', { id: 'y' }, { ...tx, logIndex: 3 });
    expect(bracketOf(upd, [open, upd, wrongClose])).toBeNull();
  });

  it('MultiplierUpdated and UIMultiplierUpdated in one transaction are one update', () => {
    const tx = { txHash: '0x' + 'e1'.repeat(32), block: 40, blockTime: 1_790_000_000 };
    const r = multiplierCheck(
      [
        log('MultiplierUpdated', { multiplier: '1003000000000000000' }, { ...tx, logIndex: 4 }),
        log('UIMultiplierUpdated', { oldMultiplier: '1000000000000000000', newMultiplier: '1003000000000000000', effectiveAtTimestamp: '1790000000' }, { ...tx, logIndex: 5 }),
      ],
      state
    );
    expect(r.updates).toHaveLength(1);
    expect(r.updates[0]).toMatchObject({ kind: 'instant', old: '1000000000000000000', new: '1003000000000000000' });
  });

  it('a scheduled update and its cancellation are reported as such', () => {
    const r = multiplierCheck(
      [
        log('UIMultiplierUpdated', { oldMultiplier: '1000000000000000000', newMultiplier: '2000000000000000000', effectiveAtTimestamp: '1790100000' }, { block: 50, blockTime: 1_790_000_000 }),
        log('UIMultiplierUpdateCancelled', { cancelledMultiplier: '2000000000000000000', cancelledEffectiveAt: '1790100000' }, { block: 51, blockTime: 1_790_000_500 }),
      ],
      state
    );
    expect(r.updates.map((u) => u.kind)).toEqual(['cancelled', 'scheduled']);
    expect(r.updates[1]).toMatchObject({ effective_at: 1_790_100_000 });
  });

  it('a pending multiplier shows only before effectiveAt', () => {
    const pending = multiplierCheck([], { ...state, new_ui_multiplier: '2000000000000000000', effective_at: state.block_time + 60 });
    expect(pending.pending).toEqual({ value: '2000000000000000000', effective_at: state.block_time + 60 });
    expect(pending.current).toBe('1000000000000000000');
    expect(multiplierCheck([], { ...state, effective_at: state.block_time }).pending).toBeNull();
  });
});

describe('adminCheck', () => {
  it("lists administrative acts newest first, with only this token's policy events", () => {
    const tokenLogs = [
      log('PolicyUpdated', { policyScope: '0x' + '00'.repeat(32), oldPolicyId: '0', newPolicyId: '7' }, { block: 1 }),
      log('Paused', { updater: A, features: ['1'] }, { block: 3 }),
      mint(A, '5', { block: 4 }),
    ];
    const managerLogs = [
      log('RedeemPaused', { updater: A, token: TOKEN }, { address: MANAGER, block: 5 }),
      log('RedeemPaused', { updater: A, token: '0xb2000000000000000000000000000000000000ff' }, { address: MANAGER, block: 6 }),
      log('Upgraded', { implementation: B }, { address: MANAGER, block: 2 }),
      created(A, '5', { block: 4 }),
    ];
    const policyLogs = [
      log('BlocklistUpdated', { policyId: '7', updater: A, blocked: true, accounts: [B] }, { address: POLICY, block: 8 }),
      log('BlocklistUpdated', { policyId: '9', updater: A, blocked: true, accounts: [B] }, { address: POLICY, block: 9 }),
    ];
    const r = adminCheck(tokenLogs, managerLogs, policyLogs, TOKEN);
    expect(r.map((e) => [e.block, e.event])).toEqual([
      [8, 'BlocklistUpdated'],
      [5, 'RedeemPaused'],
      [3, 'Paused'],
      [2, 'Upgraded'],
      [1, 'PolicyUpdated'],
    ]);
  });

describe('review follow-ups', () => {
  const state = { ui_multiplier: '1000000000000000000', new_ui_multiplier: '1000000000000000000', effective_at: 0, block_time: 1_790_000_000 };

  it('two scheduled updates in one transaction are both reported, newest first', () => {
    const tx = { txHash: '0x' + 'a7'.repeat(32), block: 60, blockTime: 1_790_000_000 };
    const r = multiplierCheck(
      [
        log('UIMultiplierUpdated', { oldMultiplier: '1000000000000000000', newMultiplier: '2000000000000000000', effectiveAtTimestamp: '1790100000' }, { ...tx, logIndex: 1 }),
        log('UIMultiplierUpdated', { oldMultiplier: '1000000000000000000', newMultiplier: '3000000000000000000', effectiveAtTimestamp: '1790200000' }, { ...tx, logIndex: 3 }),
        log('MultiplierUpdated', { multiplier: '1500000000000000000' }, { txHash: '0x' + 'a8'.repeat(32), block: 60, blockTime: 1_790_000_000, logIndex: 9 }),
      ],
      state
    );
    expect(r.updates.map((u) => u.new)).toEqual(['1500000000000000000', '3000000000000000000', '2000000000000000000']);
  });

  it("the policy a token starts on is followed too (oldPolicyId)", () => {
    const tokenLogs = [log('PolicyUpdated', { policyScope: '0x' + '00'.repeat(32), oldPolicyId: '7', newPolicyId: '9' }, { block: 10 })];
    const policyLogs = [log('BlocklistUpdated', { policyId: '7', updater: A, blocked: true, accounts: [B] }, { address: POLICY, block: 5 })];
    expect(adminCheck(tokenLogs, [], policyLogs, TOKEN).map((e) => e.event)).toEqual(['PolicyUpdated', 'BlocklistUpdated']);
  });
});
});
