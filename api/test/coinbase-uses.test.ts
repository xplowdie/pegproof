import { describe, it, expect } from 'vitest';
import { coinbaseUseEvents } from '../src/coinbase-uses.js';
import { renderEventsPage } from '../src/render/events-page.js';
import type { B20Use } from '../../b20/src/core/uses.js';

// Coinbase's record of use as events: one plain sentence each, the technical detail and the transactions
// under "Details", on /events, /events/coinbase and /coinbase.
const VERDICT = /suspect|suspicious|official|fraud|scam|fake|malicious|counterfeit|\bsafe\b|recommend/i;
const PAUSER = '0x2fb501c548aa3fe46811855c69be64ce72aebcdd';
const ADMIN = '0x38467be00970af18076fd08f6b4cf38ba91572b1';
const TX = '0x' + 'cd'.repeat(32);
const use = (over: Partial<B20Use>): B20Use => ({
  day: '2026-11-19', kind: 'role_granted', tokens: [], token_count: 0, on_manager: false, role: null, account: null, policy: null, scopes: [], features: [], entries: 0,
  senders: [ADMIN], txs: [TX], more: 0, logs: 1, ...over,
});
const one = (over: Partial<B20Use>) => coinbaseUseEvents([use(over)])[0]!;
const TRANSFER_SCOPES = ['MINT_RECEIVER_POLICY', 'TRANSFER_EXECUTOR_POLICY', 'TRANSFER_RECEIVER_POLICY', 'TRANSFER_SENDER_POLICY'];

describe('coinbaseUseEvents', () => {
  it('a setup names the tokens, the first three then a count', () => {
    expect(one({ kind: 'setup', tokens: ['AAPLc', 'MSFTc', 'NVDAc', 'TSLAc'], token_count: 4, logs: 40 }).plain).toBe('Coinbase registered 4 tokens (AAPLc, MSFTc, NVDAc and 1 more) and set their roles and allowances');
    expect(one({ kind: 'setup', tokens: ['AAPLc'], token_count: 1, logs: 9 }).plain).toBe('Coinbase registered AAPLc and set its roles and allowance');
  });

  it('a setup day with nothing but the registrations says only that they were registered', () => {
    expect(one({ kind: 'setup', tokens: ['AAPLc'], token_count: 1, logs: 1 }).plain).toBe('Coinbase registered AAPLc');
    expect(one({ kind: 'setup', tokens: ['AAPLc', 'MSFTc'], token_count: 2, logs: 2 }).plain).toBe('Coinbase registered 2 tokens (AAPLc and MSFTc)');
  });

  it('a role grant names the role, the key and the tokens; the full address and the sender are in the details', () => {
    const e = one({ kind: 'role_granted', role: 'PAUSE_ROLE', account: PAUSER, tokens: ['AAPLc'], token_count: 138 });
    expect(e).toMatchObject({ issuer: 'coinbase', kind: 'use', state: null, href: '/coinbase', question: 'create', day: '2026-11-19', txs: [TX] });
    expect(e.plain).toBe('Coinbase granted PAUSE_ROLE to 0x2fb5…bcdd on 138 tokens');
    expect(e.text).toContain(PAUSER);
    expect(e.text).toContain(ADMIN);
    expect(one({ kind: 'role_revoked', role: 'DEFAULT_ADMIN_ROLE', account: PAUSER, on_manager: true }).plain).toBe('Coinbase revoked DEFAULT_ADMIN_ROLE from 0x2fb5…bcdd on the supply manager');
  });

  it('redemptions paused, the code replaced', () => {
    expect(one({ kind: 'redeem_paused', tokens: ['SNDKc'], token_count: 1 })).toMatchObject({ plain: 'Coinbase paused redemptions of SNDKc', symbol: 'SNDKc', question: 'freeze' });
    const IMPL = '0x3f27d252526470a04d6222252e37b84580a4c6e3';
    const code = one({ kind: 'code_replaced', account: IMPL, on_manager: true });
    expect(code).toMatchObject({ plain: "Coinbase replaced the supply manager's code", question: 'change' });
    expect(code.text).toContain(IMPL);
  });

  it("a policy's log names the policy, not Coinbase: the transfer blocklist, and the list of accounts that can be seized", () => {
    expect(one({ kind: 'blocked', policy: '5', scopes: TRANSFER_SCOPES, entries: 1204 }).plain).toBe("Accounts blocked 1,204 times on the blocklist Coinbase's tokens check on transfers and mints (policy 5)");
    expect(one({ kind: 'blocked', policy: '129', scopes: ['SEIZE_EXEMPT_POLICY'], entries: 3 }).plain).toBe("Accounts made seizable 3 times on Coinbase's tokens (policy 129)");
  });

  it("a staged policy admin is pending: the old admin keeps the policy until the new one accepts", () => {
    expect(one({ kind: 'policy_admin_staged', policy: '5', account: PAUSER })).toMatchObject({ plain: 'Policy 5 has a pending admin, 0x2fb5…bcdd', question: 'freeze' });
    expect(one({ kind: 'policy_admin_changed', policy: '5', account: PAUSER }).plain).toBe('Policy 5 got a new admin, 0x2fb5…bcdd');
  });

  it('no sentence carries a verdict word; no record is no event', () => {
    const kinds: B20Use['kind'][] = ['setup', 'allowance_changed', 'caller_added', 'caller_removed', 'role_granted', 'role_revoked', 'pauser_granted', 'pauser_revoked', 'redeem_paused', 'redeem_resumed', 'paused', 'unpaused', 'code_replaced', 'policy_changed', 'blocked', 'unblocked', 'policy_admin_changed', 'policy_admin_staged'];
    for (const kind of kinds) {
      const e = one({ kind, tokens: ['AAPLc'], token_count: 1, role: 'PAUSE_ROLE', account: PAUSER, policy: '5', scopes: TRANSFER_SCOPES, features: ['0'], entries: 1 });
      expect(e.plain, kind).not.toMatch(VERDICT);
      expect(e.plain, kind).not.toMatch(/undefined|null|NaN/);
    }
    expect(coinbaseUseEvents(undefined)).toEqual([]);
    expect(coinbaseUseEvents(null)).toEqual([]);
  });

  it('on /events a use row carries the record-of-use chip and its transactions on basescan', () => {
    const html = renderEventsPage([one({ kind: 'redeem_paused', tokens: ['SNDKc'], token_count: 1 })]);
    expect(html).toContain('<span class="ctl-tag">record of use</span>');
    expect(html).toContain(`href="https://basescan.org/tx/${TX}"`);
  });
});
