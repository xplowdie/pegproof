import { describe, it, expect, beforeEach } from 'vitest';
import { buildUses, type UseLogRow } from '../src/core/uses.js';
import { ROLE_IDS } from '../src/core/abi.js';
import { policySubject } from '../src/core/filters.js';

// Coinbase's uses of its powers on its listed tokens, grouped per UTC day and kind; a new token's setup
// is one event on the day it was registered.
const T1 = '0xb200000000000000000000c2e324d24d7eecd1fb';
const T2 = '0xb2000000000000000000002d0ba3164cc74f58b7';
const OFF = '0xb2000000000000000000009b870441031d4d8a41';
const LISTED = new Map([[T1, 'AAPLc'], [T2, 'MSFTc']]);
const ADMIN = '0x38467be00970af18076fd08f6b4cf38ba91572b1';
const PAUSER = '0x2fb501c548aa3fe46811855c69be64ce72aebcdd';
const CALLER = '0x06fb2c28169d9f82d32339bc652b66558fababa8';
const SENDER_SCOPE = '0xb81736c875ab819dd97f59f2a6542cfb731ad52b4ae15a6f24df2fb02b0327f5';

let id = 0;
const at = (iso: string) => Date.parse(iso) / 1000;
function log(event: string, subject: string, iso: string, args: Record<string, unknown> = {}, over: Partial<UseLogRow> = {}): UseLogRow {
  id++;
  return { id, block: id, block_time: at(iso), tx_hash: '0x' + id.toString(16).padStart(64, '0'), log_index: 0, event, args: JSON.stringify(args), tx_from: ADMIN, subject, ...over };
}
const registered = (token: string, iso: string) => log('TokenRegistered', token, iso, { token, caller: '0x4ba3e29e254f25e94e61c4c9d67b37027331534d' });
const granted = (token: string, iso: string, role = ROLE_IDS.PAUSE_ROLE, account = PAUSER) => log('RoleGranted', token, iso, { role, account, sender: ADMIN });
const configured = (token: string, iso: string, caller = CALLER) => log('CallerConfigured', token, iso, { token, caller, amount: '1000', interval: '86400' });

beforeEach(() => {
  id = 0;
});

describe('buildUses', () => {
  it("a token's setup is one event on the day it was registered, its creation grants the day before included", () => {
    const uses = buildUses([granted(T1, '2026-11-15T23:50:00Z'), registered(T1, '2026-11-16T00:10:00Z'), configured(T1, '2026-11-16T00:11:00Z')], LISTED);
    expect(uses).toHaveLength(1);
    expect(uses[0]).toMatchObject({ day: '2026-11-16', kind: 'setup', tokens: ['AAPLc'], token_count: 1, logs: 3 });
  });

  it('a second registration is a setup event on its day; the window stays on the first', () => {
    const uses = buildUses([registered(T1, '2026-11-16T10:00:00Z'), registered(T1, '2026-11-20T10:00:00Z'), granted(T1, '2026-11-20T10:01:00Z')], LISTED);
    expect(uses.map((u) => [u.day, u.kind])).toEqual([
      ['2026-11-20', 'setup'],
      ['2026-11-20', 'role_granted'],
      ['2026-11-16', 'setup'],
    ]);
  });

  it('after setup: a known caller is an allowance change, a new one is a caller added', () => {
    const NEW = '0x80ddf07b2f63c7ec19a1b6a27a8e1ede1f32d1f8';
    const uses = buildUses([registered(T1, '2026-11-01T10:00:00Z'), configured(T1, '2026-11-01T10:01:00Z'), configured(T1, '2026-11-10T09:00:00Z'), configured(T1, '2026-11-10T09:05:00Z', NEW)], LISTED);
    expect(uses.filter((u) => u.day === '2026-11-10').map((u) => [u.kind, u.account])).toEqual([
      ['allowance_changed', CALLER],
      ['caller_added', NEW],
    ]);
  });

  it("role grants group by day, role and account across tokens; the supply manager's own are on_manager", () => {
    const uses = buildUses([granted(T1, '2026-11-19T21:08:00Z'), granted(T2, '2026-11-19T21:09:00Z'), granted('manager', '2026-11-19T21:10:00Z', ROLE_IDS.DEFAULT_ADMIN_ROLE, ADMIN)], LISTED);
    const pause = uses.find((u) => u.role === 'PAUSE_ROLE')!;
    expect(pause).toMatchObject({ kind: 'role_granted', tokens: ['AAPLc', 'MSFTc'], token_count: 2, account: PAUSER, on_manager: false, logs: 2 });
    expect(uses.find((u) => u.on_manager)).toMatchObject({ kind: 'role_granted', role: 'DEFAULT_ADMIN_ROLE', tokens: [], token_count: 0 });
  });

  it('an unnamed role keeps its id', () => {
    const odd = '0x' + 'ab'.repeat(32);
    expect(buildUses([granted(T1, '2026-11-19T21:08:00Z', odd)], LISTED)[0]!.role).toBe(odd);
  });

  it('blocklist updates count account entries on a policy a listed token uses, and none elsewhere', () => {
    const uses = buildUses(
      [
        log('PolicyUpdated', T1, '2026-07-10T10:00:00Z', { policyScope: SENDER_SCOPE, oldPolicyId: '0', newPolicyId: '5' }),
        log('BlocklistUpdated', policySubject('5'), '2026-07-22T10:00:00Z', { policyId: '5', updater: '0xec0f05c174e54fbf0fe16ad930a8afebce612812', blocked: true, accounts: ['0x1', '0x2', '0x3'] }),
        log('BlocklistUpdated', policySubject('5'), '2026-07-22T11:00:00Z', { policyId: '5', blocked: true }),
        log('BlocklistUpdated', policySubject('118'), '2026-07-22T12:00:00Z', { policyId: '118', blocked: true, accounts: ['0x4'] }),
      ],
      LISTED
    );
    const blocked = uses.filter((u) => u.kind === 'blocked');
    expect(blocked).toHaveLength(1);
    expect(blocked[0]).toMatchObject({ day: '2026-07-22', policy: '5', entries: 3, logs: 2, scopes: ['TRANSFER_SENDER_POLICY'] });
  });

  it('redemptions paused and resumed, and the code replaced', () => {
    const IMPL = '0x3f27d252526470a04d6222252e37b84580a4c6e3';
    const uses = buildUses(
      [
        log('RedeemPaused', T1, '2026-11-19T21:09:00Z', { updater: PAUSER, token: T1 }),
        log('RedeemUnpaused', T1, '2026-11-20T14:36:00Z', { updater: PAUSER, token: T1 }),
        log('Upgraded', 'manager', '2026-08-11T10:00:00Z', { implementation: IMPL }),
      ],
      LISTED
    );
    expect(uses.map((u) => [u.day, u.kind, u.tokens])).toEqual([
      ['2026-11-20', 'redeem_resumed', ['AAPLc']],
      ['2026-11-19', 'redeem_paused', ['AAPLc']],
      ['2026-08-11', 'code_replaced', []],
    ]);
    expect(uses[2]).toMatchObject({ account: IMPL, on_manager: true });
  });

  it('off-list tokens are not listed', () => {
    expect(buildUses([granted(OFF, '2026-11-19T21:08:00Z')], LISTED)).toEqual([]);
  });

  it("newest day first, kinds in the table's order within a day; at most 5 transactions, then more", () => {
    const rows = Array.from({ length: 7 }, (_, i) => granted(T1, `2026-11-19T21:0${i}:00Z`));
    const uses = buildUses([log('RedeemPaused', T1, '2026-11-19T22:00:00Z', { token: T1 }), ...rows], LISTED);
    expect(uses.map((u) => u.kind)).toEqual(['role_granted', 'redeem_paused']);
    expect(uses[0]).toMatchObject({ txs: rows.slice(0, 5).map((r) => r.tx_hash), more: 2, logs: 7, senders: [ADMIN] });
  });

  it("a pause, a redemption pause or a revoke inside a new token's first day is its own event, not folded into the setup", () => {
    const uses = buildUses(
      [registered(T1, '2026-11-16T10:00:00Z'), granted(T1, '2026-11-16T10:01:00Z'), log('RedeemPaused', T1, '2026-11-16T14:00:00Z', { token: T1 }), log('RoleRevoked', T1, '2026-11-16T15:00:00Z', { role: ROLE_IDS.PAUSE_ROLE, account: PAUSER })],
      LISTED
    );
    expect(uses.map((u) => [u.day, u.kind, u.logs])).toEqual([
      ['2026-11-16', 'setup', 2],
      ['2026-11-16', 'role_revoked', 1],
      ['2026-11-16', 'redeem_paused', 1],
    ]);
  });

  it('a staged policy admin is a pending admin, apart from one that took over', () => {
    const uses = buildUses(
      [
        log('PolicyUpdated', T1, '2026-07-10T10:00:00Z', { policyScope: SENDER_SCOPE, oldPolicyId: '0', newPolicyId: '5' }),
        log('PolicyAdminStaged', policySubject('5'), '2026-08-06T10:00:00Z', { policyId: '5', currentAdmin: ADMIN, pendingAdmin: PAUSER }),
        log('PolicyAdminUpdated', policySubject('5'), '2026-08-07T10:00:00Z', { policyId: '5', previousAdmin: ADMIN, newAdmin: PAUSER }),
      ],
      LISTED
    );
    expect(uses.filter((u) => u.kind.startsWith('policy_admin')).map((u) => [u.day, u.kind, u.account])).toEqual([
      ['2026-08-07', 'policy_admin_changed', PAUSER],
      ['2026-08-06', 'policy_admin_staged', PAUSER],
    ]);
  });

  it('a caller removed and configured again is a caller added, not an allowance change', () => {
    const uses = buildUses(
      [configured(T1, '2026-11-01T10:00:00Z'), log('CallerRemoved', T1, '2026-11-05T10:00:00Z', { token: T1, caller: CALLER }), configured(T1, '2026-11-20T10:00:00Z')],
      LISTED
    );
    expect(uses.map((u) => [u.day, u.kind])).toEqual([
      ['2026-11-20', 'caller_added'],
      ['2026-11-05', 'caller_removed'],
      ['2026-11-01', 'caller_added'],
    ]);
  });
});
