/**
 * Coinbase's record of use as site events: the B20 monitor's uses (b20/src/core/uses.ts), one plain
 * sentence each. A sentence starts with "Coinbase" only for logs of its own contracts (its tokens, the
 * supply manager); a policy's log names the policy. The details keep the full addresses and the keys that
 * sent the transactions. Pure.
 */
import { PAUSABLE_FEATURES, TRANSFER_GATE_SCOPES } from '../../b20/src/core/abi.js';
import type { B20Use } from '../../b20/src/core/uses.js';
import type { QuestionId } from './control.js';
import type { SiteEvent } from './events.js';
import { joinNames as andList } from './issuers.js';
import { n, times } from './record-of-use.js';
import { truncateAddress as short } from './render/format.js';

const full = (a: string) => a;

const FEATURE_WORDS: Record<(typeof PAUSABLE_FEATURES)[number], string> = { TRANSFER: 'transfers', MINT: 'mints', BURN: 'burns', SEIZE: 'seizures' };
const TRANSFER_SCOPES: ReadonlySet<string> = new Set(TRANSFER_GATE_SCOPES);

/** "AAPLc", "138 tokens" or "the supply manager". */
function where(u: B20Use): string {
  if (u.on_manager) return 'the supply manager';
  return u.token_count === 1 ? u.tokens[0]! : `${n(u.token_count)} tokens`;
}

function registered(u: B20Use): string {
  // One log per registration: a day that holds no more set nothing else, and says so.
  const set = u.logs > u.token_count;
  if (u.token_count === 1) return `Coinbase registered ${u.tokens[0]}${set ? ' and set its roles and allowance' : ''}`;
  const names = u.token_count <= 3 ? andList(u.tokens) : `${u.tokens.slice(0, 3).join(', ')} and ${n(u.token_count - 3)} more`;
  return `Coinbase registered ${n(u.token_count)} tokens (${names})${set ? ' and set their roles and allowances' : ''}`;
}

function onPolicy(u: B20Use): string {
  const blocked = u.kind === 'blocked';
  if (u.scopes.length > 0 && u.scopes.every((s) => TRANSFER_SCOPES.has(s)))
    return `Accounts ${blocked ? 'blocked' : 'unblocked'} ${times(u.entries)} on the blocklist Coinbase's tokens check on transfers and mints (policy ${u.policy})`;
  // A blocklist on the seize-exempt scope exempts everyone not on it: a blocked account can be seized.
  if (u.scopes.length === 1 && u.scopes[0] === 'SEIZE_EXEMPT_POLICY')
    return `Accounts made ${blocked ? 'seizable' : 'exempt from seizure'} ${times(u.entries)} on Coinbase's tokens (policy ${u.policy})`;
  return `Accounts ${blocked ? 'blocked' : 'unblocked'} ${times(u.entries)} on policy ${u.policy}, which Coinbase's tokens use`;
}

function sentence(u: B20Use, addr: (a: string) => string): string {
  const who = u.account ? addr(u.account) : 'an account';
  switch (u.kind) {
    case 'setup':
      return registered(u);
    case 'allowance_changed':
      return `Coinbase changed the mint allowance of ${where(u)}`;
    case 'caller_added':
      return `Coinbase gave ${who} a mint allowance on ${where(u)}`;
    case 'caller_removed':
      return `Coinbase removed ${who}'s mint allowance on ${where(u)}`;
    case 'role_granted':
      return `Coinbase granted ${u.role} to ${who} on ${where(u)}`;
    case 'role_revoked':
      return `Coinbase revoked ${u.role} from ${who} on ${where(u)}`;
    case 'pauser_granted':
      return `Coinbase made ${who} a redemption pauser on ${where(u)}`;
    case 'pauser_revoked':
      return `Coinbase removed redemption pauser ${who} from ${where(u)}`;
    case 'redeem_paused':
      return `Coinbase paused redemptions of ${where(u)}`;
    case 'redeem_resumed':
      return `Coinbase resumed redemptions of ${where(u)}`;
    case 'paused':
    case 'unpaused': {
      const what = andList(u.features.map((f) => { const name = PAUSABLE_FEATURES[Number(f)]; return name ? FEATURE_WORDS[name] : `feature ${f}`; }));
      return `Coinbase ${u.kind === 'paused' ? 'paused' : 'resumed'} ${what ? `${what} of ` : ''}${where(u)}`;
    }
    case 'code_replaced':
      return "Coinbase replaced the supply manager's code";
    case 'policy_changed':
      return `Coinbase changed a policy of ${where(u)}`;
    case 'blocked':
    case 'unblocked':
      return onPolicy(u);
    case 'policy_admin_changed':
      return `Policy ${u.policy} got a new admin, ${who}`;
    case 'policy_admin_staged':
      return `Policy ${u.policy} has a pending admin, ${who}`;
  }
}

function details(u: B20Use): string {
  const parts = [`${sentence(u, full)}.`];
  if (u.kind === 'code_replaced' && u.account) parts.push(`New implementation: ${u.account}.`);
  if (u.kind === 'policy_changed' && u.policy) parts.push(`New policy: ${u.policy}.`);
  if (u.scopes.length > 0) parts.push(`Scopes: ${u.scopes.join(', ')}.`);
  if (u.token_count > 1) parts.push(`Tokens: ${u.tokens.join(', ')}${u.token_count > u.tokens.length ? ` and ${n(u.token_count - u.tokens.length)} more` : ''}.`);
  if (u.senders.length > 0) parts.push(`Sent by ${u.senders.join(', ')}.`);
  if (u.more > 0) parts.push(`${n(u.txs.length + u.more)} transactions; the first ${u.txs.length} linked.`);
  return parts.join(' ');
}

function questionOf(u: B20Use): QuestionId {
  if (u.kind === 'code_replaced') return 'change';
  if (['setup', 'allowance_changed', 'caller_added', 'caller_removed', 'role_granted', 'role_revoked'].includes(u.kind)) return 'create';
  return 'freeze';
}

export function coinbaseUseEvents(uses: readonly B20Use[] | null | undefined): SiteEvent[] {
  return (uses ?? []).map((u) => ({
    day: u.day,
    issuer: 'coinbase' as const,
    symbol: u.token_count === 1 && !u.on_manager ? u.tokens[0]! : null,
    text: details(u),
    plain: sentence(u, short),
    state: null,
    kind: 'use' as const,
    txs: u.txs,
    href: '/coinbase',
    question: questionOf(u),
  }));
}
