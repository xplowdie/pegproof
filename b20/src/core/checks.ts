/**
 * The six B20 checks as pure functions over decoded logs and one state read. Each returns facts with
 * their transactions, never a verdict. Integers stay bigint inside and decimal strings outside.
 */
import { roleName } from './abi.js';
import { bracketOf, type AnnouncementRef } from './brackets.js';
import type { DecodedLog } from './types.js';

const ZERO = '0x0000000000000000000000000000000000000000';
const s = (v: unknown) => String(v ?? '');
const big = (v: unknown) => BigInt(s(v) || '0');
const byOrder = (a: DecodedLog, b: DecodedLog) => a.block - b.block || a.logIndex - b.logIndex;
const isMint = (l: DecodedLog) => l.event === 'Transfer' && l.args.from === ZERO;
const isBurn = (l: DecodedLog) => l.event === 'Transfer' && l.args.to === ZERO;
const forToken = (token: string) => (l: DecodedLog) => s(l.args.token).toLowerCase() === token.toLowerCase();

export interface SupplyResult {
  status: 'match' | 'mismatch';
  minted: string;
  burned: string;
  net: string;
  total_supply: string;
  diff: string;
  at_block: number;
}

/** Minted minus burned up to `atBlock`, against totalSupply() read at that block. */
export function supplyCheck(tokenLogs: readonly DecodedLog[], totalSupply: string, atBlock: number): SupplyResult {
  let minted = 0n;
  let burned = 0n;
  for (const l of tokenLogs) {
    if (l.block > atBlock) continue;
    if (isMint(l)) minted += big(l.args.amount);
    else if (isBurn(l)) burned += big(l.args.amount);
  }
  const net = minted - burned;
  const diff = net - BigInt(totalSupply);
  return { status: diff === 0n ? 'match' : 'mismatch', minted: String(minted), burned: String(burned), net: String(net), total_supply: totalSupply, diff: String(diff), at_block: atBlock };
}

export interface MintPathResult {
  mints: number;
  with_created: number;
  without_created: { tx_hash: string; to: string; amount: string; block: number }[];
}

/** Every mint should have the supply manager's Created(token, to, amount) in its transaction; each Created is used once. */
export function mintPathCheck(tokenLogs: readonly DecodedLog[], managerLogs: readonly DecodedLog[]): MintPathResult {
  const mints = tokenLogs.filter(isMint).sort(byOrder);
  const token = mints[0]?.address;
  const pool = new Map<string, number>();
  for (const c of managerLogs) {
    if (c.event !== 'Created' || (token && !forToken(token)(c))) continue;
    const key = `${c.txHash}|${s(c.args.to)}|${s(c.args.amount)}`;
    pool.set(key, (pool.get(key) ?? 0) + 1);
  }
  const without: MintPathResult['without_created'] = [];
  for (const m of mints) {
    const key = `${m.txHash}|${s(m.args.to)}|${s(m.args.amount)}`;
    const left = pool.get(key) ?? 0;
    if (left > 0) pool.set(key, left - 1);
    else without.push({ tx_hash: m.txHash, to: s(m.args.to), amount: s(m.args.amount), block: m.block });
  }
  return { mints: mints.length, with_created: mints.length - without.length, without_created: without };
}

export interface AllowanceCaller {
  caller: string;
  amount: string;
  interval_s: number;
  max_per_window: string;
  configured_block: number;
  configured_tx: string;
  removed: boolean;
  observed_max_window: string;
  created_count: number;
}

export interface AllowanceResult {
  callers: AllowanceCaller[];
  history: { block: number; tx_hash: string; event: 'CallerConfigured' | 'CallerRemoved'; caller: string; amount: string | null; interval_s: number | null }[];
}

/** The largest sum of amounts inside any window of `interval` seconds, over time-sorted points. */
function maxWindow(points: readonly { t: number; amount: bigint }[], interval: number): bigint {
  let best = 0n;
  let sum = 0n;
  let start = 0;
  for (let end = 0; end < points.length; end++) {
    sum += points[end]!.amount;
    while (points[end]!.t - points[start]!.t >= interval) sum -= points[start++]!.amount;
    if (sum > best) best = sum;
  }
  return best;
}

/**
 * Mint allowances per caller. The supply manager refills an allowance linearly (seconds since last set
 * × amount / interval, capped at amount) and a reconfiguration refills it at once, so up to twice the
 * amount can be minted inside one interval: max_per_window states that, it is not a breach.
 */
export function allowanceCheck(managerLogs: readonly DecodedLog[], token: string): AllowanceResult {
  const mine = managerLogs.filter(forToken(token)).sort(byOrder);
  const history: AllowanceResult['history'] = [];
  const configs = new Map<string, { amount: string; interval: number; block: number; tx: string; removed: boolean }>();
  for (const l of mine) {
    if (l.event === 'CallerConfigured') {
      const caller = s(l.args.caller);
      configs.set(caller, { amount: s(l.args.amount), interval: Number(l.args.interval), block: l.block, tx: l.txHash, removed: false });
      history.push({ block: l.block, tx_hash: l.txHash, event: 'CallerConfigured', caller, amount: s(l.args.amount), interval_s: Number(l.args.interval) });
    } else if (l.event === 'CallerRemoved') {
      const caller = s(l.args.caller);
      const c = configs.get(caller);
      if (c) c.removed = true;
      history.push({ block: l.block, tx_hash: l.txHash, event: 'CallerRemoved', caller, amount: null, interval_s: null });
    }
  }
  // create() is called by the configured caller; the caller is known when it sent the transaction itself.
  const createdBy = new Map<string, { t: number; amount: bigint }[]>();
  for (const l of mine) {
    if (l.event !== 'Created') continue;
    const caller = l.txTo === l.address && l.txFrom ? l.txFrom : 'unknown';
    if (!createdBy.has(caller)) createdBy.set(caller, []);
    createdBy.get(caller)!.push({ t: l.blockTime, amount: big(l.args.amount) });
  }
  const names = new Set([...configs.keys(), ...createdBy.keys()]);
  const callers: AllowanceCaller[] = [...names].map((caller) => {
    const c = configs.get(caller);
    const points = (createdBy.get(caller) ?? []).sort((a, b) => a.t - b.t);
    const interval = c?.interval ?? 0;
    return {
      caller,
      amount: c?.amount ?? '0',
      interval_s: interval,
      max_per_window: c ? String(2n * BigInt(c.amount)) : '0',
      configured_block: c?.block ?? 0,
      configured_tx: c?.tx ?? '',
      removed: c?.removed ?? false,
      observed_max_window: String(interval > 0 ? maxWindow(points, interval) : points.reduce((a, p) => a + p.amount, 0n)),
      created_count: points.length,
    };
  });
  return { callers, history };
}

export interface RolesResult {
  holders: Record<string, string[]>;
  changes: { block: number; tx_hash: string; event: 'RoleGranted' | 'RoleRevoked' | 'RoleAdminChanged'; role: string; account: string | null; sender: string | null }[];
}

/** Current holders of each role on one contract, rebuilt from its grants and revokes in log order. */
export function rolesCheck(contractLogs: readonly DecodedLog[]): RolesResult {
  const holders = new Map<string, Set<string>>();
  const changes: RolesResult['changes'] = [];
  for (const l of [...contractLogs].sort(byOrder)) {
    if (l.event !== 'RoleGranted' && l.event !== 'RoleRevoked' && l.event !== 'RoleAdminChanged') continue;
    const role = roleName(s(l.args.role));
    if (l.event === 'RoleAdminChanged') {
      changes.push({ block: l.block, tx_hash: l.txHash, event: l.event, role, account: null, sender: null });
      continue;
    }
    const account = s(l.args.account);
    if (!holders.has(role)) holders.set(role, new Set());
    if (l.event === 'RoleGranted') holders.get(role)!.add(account);
    else holders.get(role)!.delete(account);
    changes.push({ block: l.block, tx_hash: l.txHash, event: l.event, role, account, sender: s(l.args.sender) || null });
  }
  return { holders: Object.fromEntries([...holders].map(([r, set]) => [r, [...set].sort()])), changes };
}

export interface MultiplierUpdate {
  block: number;
  tx_hash: string;
  kind: 'scheduled' | 'instant' | 'cancelled';
  old: string | null;
  new: string | null;
  effective_at: number | null;
  announcement: AnnouncementRef | null;
}

export interface MultiplierResult {
  current: string;
  pending: { value: string; effective_at: number } | null;
  updates: MultiplierUpdate[];
}

/**
 * Multiplier changes, newest first, each with the announcement that wraps it (or null). The deprecated
 * instant setter emits MultiplierUpdated, sometimes beside UIMultiplierUpdated: one change per transaction.
 */
export function multiplierCheck(
  tokenLogs: readonly DecodedLog[],
  state: { ui_multiplier: string; new_ui_multiplier: string; effective_at: number; block_time: number }
): MultiplierResult {
  const updates: MultiplierUpdate[] = [];
  const byTx = new Map<string, DecodedLog[]>();
  for (const l of tokenLogs) {
    if (!byTx.has(l.txHash)) byTx.set(l.txHash, []);
    byTx.get(l.txHash)!.push(l);
  }
  const keyed: { u: MultiplierUpdate; logIndex: number }[] = [];
  for (const txLogs of byTx.values()) {
    const sorted = txLogs.sort(byOrder);
    const ui = sorted.filter((l) => l.event === 'UIMultiplierUpdated');
    for (const c of sorted.filter((l) => l.event === 'UIMultiplierUpdateCancelled')) {
      keyed.push({ logIndex: c.logIndex, u: { block: c.block, tx_hash: c.txHash, kind: 'cancelled', old: null, new: s(c.args.cancelledMultiplier), effective_at: Number(c.args.cancelledEffectiveAt), announcement: bracketOf(c, sorted) } });
    }
    // The deprecated instant setter emits MultiplierUpdated beside a UIMultiplierUpdated of the same value:
    // that pair is one change. A MultiplierUpdated with no such partner is a change of its own.
    const paired = new Set<DecodedLog>();
    for (const legacy of sorted.filter((l) => l.event === 'MultiplierUpdated')) {
      const partner = ui.find((u) => !paired.has(u) && s(u.args.newMultiplier) === s(legacy.args.multiplier));
      if (partner) {
        paired.add(partner);
        continue;
      }
      keyed.push({ logIndex: legacy.logIndex, u: { block: legacy.block, tx_hash: legacy.txHash, kind: 'instant', old: null, new: s(legacy.args.multiplier), effective_at: legacy.blockTime, announcement: bracketOf(legacy, sorted) } });
    }
    for (const u of ui) {
      const effective = Number(u.args.effectiveAtTimestamp);
      const kind = paired.has(u) || effective <= u.blockTime ? 'instant' : 'scheduled';
      keyed.push({ logIndex: u.logIndex, u: { block: u.block, tx_hash: u.txHash, kind, old: s(u.args.oldMultiplier), new: s(u.args.newMultiplier), effective_at: effective, announcement: bracketOf(u, sorted) } });
    }
  }
  keyed.sort((a, b) => b.u.block - a.u.block || b.logIndex - a.logIndex);
  updates.push(...keyed.map((k) => k.u));
  const pending = state.effective_at > state.block_time ? { value: state.new_ui_multiplier, effective_at: state.effective_at } : null;
  return { current: state.ui_multiplier, pending, updates };
}

export interface AdminEvent {
  block: number;
  tx_hash: string;
  event: string;
  args: Record<string, unknown>;
}

/** Every policy id a token has used: each PolicyUpdated's new one, and the one it started on. */
export function policyIdsOf(tokenLogs: readonly DecodedLog[]): string[] {
  const ids = new Set<string>();
  for (const l of tokenLogs) {
    if (l.event !== 'PolicyUpdated') continue;
    ids.add(s(l.args.newPolicyId));
    if (s(l.args.oldPolicyId) !== '0') ids.add(s(l.args.oldPolicyId));
  }
  return [...ids];
}

const TOKEN_ADMIN = new Set(['Paused', 'Unpaused', 'SupplyCapUpdated', 'PolicyUpdated', 'Seized', 'BurnedBlocked', 'LastAdminRenounced']);
const MANAGER_TOKEN_ADMIN = new Set(['RedeemPaused', 'RedeemUnpaused', 'MinimumRedeemableSharesUpdated', 'RedeemPauserGranted', 'RedeemPauserRevoked', 'TokenRegistered', 'TokenDeregistered']);
/** Supply-manager acts that apply to every token. */
const MANAGER_GLOBAL_ADMIN = new Set(['Upgraded', 'RedeemPolicyIdUpdated']);

/**
 * Administrative acts that touch this token, newest first: its own pauses, cap, policy, seizures and
 * blocked burns; the supply manager's redemption settings for it and its upgrades; and the policy
 * registry's events for the policy ids this token has used.
 */
export function adminCheck(tokenLogs: readonly DecodedLog[], managerLogs: readonly DecodedLog[], policyLogs: readonly DecodedLog[], token: string): AdminEvent[] {
  const policyIds = new Set(policyIdsOf(tokenLogs));
  const picked = [
    ...tokenLogs.filter((l) => TOKEN_ADMIN.has(l.event)),
    ...managerLogs.filter((l) => MANAGER_GLOBAL_ADMIN.has(l.event) || (MANAGER_TOKEN_ADMIN.has(l.event) && forToken(token)(l))),
    ...policyLogs.filter((l) => policyIds.has(s(l.args.policyId))),
  ];
  return picked
    .sort((a, b) => b.block - a.block || b.logIndex - a.logIndex)
    .map((l) => ({ block: l.block, tx_hash: l.txHash, event: l.event, args: l.args }));
}
