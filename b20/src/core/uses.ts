/**
 * Coinbase's uses of its powers on its listed tokens, read from the stored logs and grouped per UTC day
 * and kind for the site's events. A new token's setup (its roles, policies, caller and pauser, set around
 * its registration) is one event on the day it was registered, so it does not bury the later changes.
 * Pure: the store reads the rows, the api writes the sentences.
 */
import { POLICY_SCOPE_NAMES, policiesInUse, roleName } from './abi.js';
import { policySubject } from './filters.js';

/** In the order an event of each kind is listed within a day. */
const KINDS = [
  'setup',
  'allowance_changed',
  'caller_added',
  'caller_removed',
  'role_granted',
  'role_revoked',
  'pauser_granted',
  'pauser_revoked',
  'redeem_paused',
  'redeem_resumed',
  'paused',
  'unpaused',
  'code_replaced',
  'policy_changed',
  'blocked',
  'unblocked',
  'policy_admin_changed',
  'policy_admin_staged',
] as const;

export type B20UseKind = (typeof KINDS)[number];

export interface B20Use {
  /** UTC day, YYYY-MM-DD. */
  day: string;
  kind: B20UseKind;
  /** Symbols, at most MAX_TOKENS, sorted; [] for the supply manager and policies. */
  tokens: string[];
  token_count: number;
  /** A role or code change on the supply manager itself. */
  on_manager: boolean;
  /** The role's name; an id base-std does not name stays the id. */
  role: string | null;
  /** The grantee, caller, pauser, new implementation or new policy admin. */
  account: string | null;
  /** The policy id: blocked, unblocked, policy_admin_changed and _staged; the new id for policy_changed. */
  policy: string | null;
  /** The scopes listed tokens bind that policy to (blocked, unblocked, policy_admin_changed and _staged). */
  scopes: string[];
  /** Paused or Unpaused feature ids. */
  features: string[];
  /** Account entries blocked or unblocked (an account blocked twice counts twice). */
  entries: number;
  /** The keys that sent the transactions. */
  senders: string[];
  /** The first MAX_TXS distinct transactions, in log order. */
  txs: string[];
  /** Further distinct transactions. */
  more: number;
  logs: number;
}

export interface UseLogRow {
  id: number;
  block: number;
  block_time: number;
  tx_hash: string;
  log_index: number;
  event: string;
  args: string;
  tx_from: string | null;
  subject: string;
}

/** The logs the record reads; the partial index idx_b20_logs_control_subject (schema.sql) lists the same names. */
export const USE_EVENTS: readonly string[] = [
  'TokenRegistered',
  'RoleGranted',
  'RoleRevoked',
  'CallerConfigured',
  'CallerRemoved',
  'RedeemPauserGranted',
  'RedeemPauserRevoked',
  'RedeemPaused',
  'RedeemUnpaused',
  'Paused',
  'Unpaused',
  'Upgraded',
  'PolicyUpdated',
  'BlocklistUpdated',
  'PolicyAdminStaged',
  'PolicyAdminUpdated',
];

const SETUP_WINDOW_S = 86_400;
/** What setting a token up emits: in its first day these fold into its setup. A pause, a revoke, a removal
 * or a blocklist change in that day is a use like any other and is listed as such. */
const SETUP_EVENTS: ReadonlySet<string> = new Set(['RoleGranted', 'CallerConfigured', 'RedeemPauserGranted', 'PolicyUpdated']);
const MAX_TXS = 5;
const MAX_TOKENS = 10;
/** Policy 0 is ALWAYS_ALLOW, a built-in with no admin and no members. */
const ALWAYS_ALLOW = '0';

interface Group {
  use: B20Use;
  tokens: Set<string>;
  /** In log order. */
  txs: Set<string>;
  senders: Set<string>;
  features: Set<string>;
}

const lower = (v: unknown) => String(v ?? '').toLowerCase();
const utcDay = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);

function parse(args: string): Record<string, unknown> {
  try {
    const a = JSON.parse(args) as unknown;
    return a && typeof a === 'object' ? (a as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function buildUses(rows: readonly UseLogRow[], listed: ReadonlyMap<string, string>): B20Use[] {
  const sorted = [...rows].sort((a, b) => a.block - b.block || a.log_index - b.log_index);
  const symbolOf = (subject: string) => listed.get(subject);

  const firstRegistration = new Map<string, number>();
  const bindings: Parameters<typeof policiesInUse>[0][number][] = [];
  for (const r of sorted) {
    const subject = lower(r.subject);
    if (!symbolOf(subject)) continue;
    if (r.event === 'TokenRegistered' && !firstRegistration.has(subject)) firstRegistration.set(subject, r.block_time);
    if (r.event === 'PolicyUpdated') {
      const a = parse(r.args);
      bindings.push({ token: subject, scope: lower(a.policyScope), newPolicyId: String(a.newPolicyId ?? ''), block: r.block, logIndex: r.log_index });
    }
  }
  const scopesOf = new Map<string, Set<string>>();
  for (const [scope, byId] of policiesInUse(bindings))
    for (const policy of byId.keys()) if (policy !== ALWAYS_ALLOW) scopesOf.set(policy, (scopesOf.get(policy) ?? new Set()).add(POLICY_SCOPE_NAMES[scope] ?? scope));

  const groups = new Map<string, Group>();
  const add = (key: string, r: UseLogRow, fields: Partial<B20Use> & { kind: B20UseKind; day: string }, token?: string) => {
    let g = groups.get(key);
    if (!g) {
      g = {
        use: { tokens: [], token_count: 0, on_manager: false, role: null, account: null, policy: null, scopes: [], features: [], entries: 0, senders: [], txs: [], more: 0, logs: 0, ...fields },
        tokens: new Set(),
        txs: new Set(),
        senders: new Set(),
        features: new Set(),
      };
      groups.set(key, g);
    }
    if (token) g.tokens.add(token);
    g.txs.add(r.tx_hash);
    if (r.tx_from) g.senders.add(r.tx_from.toLowerCase());
    g.use.logs++;
    return g;
  };

  const callers = new Set<string>();
  for (const r of sorted) {
    const a = parse(r.args);
    const subject = lower(r.subject);
    const day = utcDay(r.block_time);
    const symbol = symbolOf(subject);

    if (symbol) {
      const first = firstRegistration.get(subject);
      if (r.event === 'CallerConfigured') {
        const pair = `${subject}|${lower(a.caller)}`;
        const known = callers.has(pair);
        callers.add(pair);
        if (first === undefined || r.block_time > first + SETUP_WINDOW_S) {
          const kind = known ? 'allowance_changed' : 'caller_added';
          add(`${day}|${kind}|${lower(a.caller)}`, r, { day, kind, account: lower(a.caller) }, symbol);
          continue;
        }
      }
      if (r.event === 'TokenRegistered') {
        add(`${day}|setup`, r, { day, kind: 'setup' }, symbol);
        continue;
      }
      if (first !== undefined && r.block_time <= first + SETUP_WINDOW_S && SETUP_EVENTS.has(r.event)) {
        const regDay = utcDay(first);
        add(`${regDay}|setup`, r, { day: regDay, kind: 'setup' }, symbol);
        continue;
      }
      switch (r.event) {
        case 'CallerRemoved':
          // A caller configured again after this is a new caller, not a changed allowance.
          callers.delete(`${subject}|${lower(a.caller)}`);
          add(`${day}|caller_removed|${lower(a.caller)}`, r, { day, kind: 'caller_removed', account: lower(a.caller) }, symbol);
          break;
        case 'RoleGranted':
        case 'RoleRevoked': {
          const kind = r.event === 'RoleGranted' ? 'role_granted' : 'role_revoked';
          const role = roleName(String(a.role ?? ''));
          add(`${day}|${kind}|${role}|${lower(a.account)}`, r, { day, kind, role, account: lower(a.account) }, symbol);
          break;
        }
        case 'RedeemPauserGranted':
        case 'RedeemPauserRevoked': {
          const kind = r.event === 'RedeemPauserGranted' ? 'pauser_granted' : 'pauser_revoked';
          add(`${day}|${kind}|${lower(a.pauser)}`, r, { day, kind, account: lower(a.pauser) }, symbol);
          break;
        }
        case 'RedeemPaused':
        case 'RedeemUnpaused': {
          const kind = r.event === 'RedeemPaused' ? 'redeem_paused' : 'redeem_resumed';
          add(`${day}|${kind}`, r, { day, kind }, symbol);
          break;
        }
        case 'Paused':
        case 'Unpaused': {
          const kind = r.event === 'Paused' ? 'paused' : 'unpaused';
          const g = add(`${day}|${kind}`, r, { day, kind }, symbol);
          for (const f of Array.isArray(a.features) ? a.features : []) g.features.add(String(f));
          break;
        }
        case 'PolicyUpdated': {
          const policy = String(a.newPolicyId ?? '');
          add(`${day}|policy_changed|${policy}`, r, { day, kind: 'policy_changed', policy }, symbol);
          break;
        }
      }
      continue;
    }

    if (subject === 'manager') {
      if (r.event === 'RoleGranted' || r.event === 'RoleRevoked') {
        const kind = r.event === 'RoleGranted' ? 'role_granted' : 'role_revoked';
        const role = roleName(String(a.role ?? ''));
        add(`${day}|${kind}|${role}|${lower(a.account)}|manager`, r, { day, kind, role, account: lower(a.account), on_manager: true });
      } else if (r.event === 'Upgraded') {
        add(`${day}|code_replaced|${lower(a.implementation)}`, r, { day, kind: 'code_replaced', account: lower(a.implementation), on_manager: true });
      }
      continue;
    }

    const policy = subject.startsWith(policySubject('')) ? subject.slice(policySubject('').length) : undefined;
    if (policy === undefined || !scopesOf.has(policy)) continue;
    const scopes = [...scopesOf.get(policy)!].sort();
    if (r.event === 'BlocklistUpdated') {
      const kind = a.blocked === true || a.blocked === 'true' ? 'blocked' : 'unblocked';
      const g = add(`${day}|${kind}|${policy}`, r, { day, kind, policy, scopes });
      g.use.entries += Array.isArray(a.accounts) ? a.accounts.length : 0;
    } else if (r.event === 'PolicyAdminStaged' || r.event === 'PolicyAdminUpdated') {
      // Staged is only a nomination: the old admin keeps the policy until the new one accepts.
      const kind = r.event === 'PolicyAdminStaged' ? 'policy_admin_staged' : 'policy_admin_changed';
      const account = lower(r.event === 'PolicyAdminStaged' ? a.pendingAdmin : a.newAdmin);
      add(`${day}|${kind}|${policy}|${account}`, r, { day, kind, policy, scopes, account });
    }
  }

  return [...groups.values()]
    .map((g, i) => ({ g, i }))
    .sort((x, y) => y.g.use.day.localeCompare(x.g.use.day) || KINDS.indexOf(x.g.use.kind) - KINDS.indexOf(y.g.use.kind) || x.i - y.i)
    .map(({ g }) => {
      const tokens = [...g.tokens].sort();
      return {
        ...g.use,
        tokens: tokens.slice(0, MAX_TOKENS),
        token_count: tokens.length,
        features: [...g.features].sort(),
        senders: [...g.senders],
        txs: [...g.txs].slice(0, MAX_TXS),
        more: Math.max(0, g.txs.size - MAX_TXS),
      };
    });
}
