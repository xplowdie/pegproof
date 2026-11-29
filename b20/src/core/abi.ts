/**
 * Event signatures of B20 tokens (base-std IB20, IB20Asset, IERC8056), the token supply manager
 * (verified source of both implementations), the B20 factory precompile and the policy registry.
 * Enums are uint8 in the ABI.
 */
import { keccak256, parseAbi, toBytes, toEventSelector, type AbiEvent } from 'viem';
import type { B20EventName } from './types.js';

export const TOKEN_EVENTS_ABI = parseAbi([
  'event Transfer(address indexed from, address indexed to, uint256 amount)',
  'event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)',
  'event RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender)',
  'event RoleAdminChanged(bytes32 indexed role, bytes32 indexed previousAdminRole, bytes32 indexed newAdminRole)',
  'event LastAdminRenounced(address indexed previousAdmin)',
  'event Paused(address indexed updater, uint8[] features)',
  'event Unpaused(address indexed updater, uint8[] features)',
  'event PolicyUpdated(bytes32 indexed policyScope, uint64 oldPolicyId, uint64 newPolicyId)',
  'event SupplyCapUpdated(address indexed updater, uint256 oldSupplyCap, uint256 newSupplyCap)',
  'event Seized(address indexed caller, address indexed from, address indexed to, uint256 amount)',
  'event BurnedBlocked(address indexed caller, address indexed from, uint256 amount)',
  'event MultiplierUpdated(uint256 multiplier)',
  'event UIMultiplierUpdated(uint256 oldMultiplier, uint256 newMultiplier, uint256 effectiveAtTimestamp)',
  'event UIMultiplierUpdateCancelled(uint256 cancelledMultiplier, uint256 cancelledEffectiveAt)',
  'event Announcement(address indexed caller, string id, string description, string uri)',
  'event EndAnnouncement(string id)',
]);

/** The supply manager's current implementation. Role events share their topics with the token's. */
export const SUPPLY_MANAGER_EVENTS_ABI = parseAbi([
  'event Created(address indexed token, address indexed to, uint256 amount, string mintId)',
  'event Redeemed(address indexed token, address indexed from, uint256 amount, uint256 multiplier)',
  'event CallerConfigured(address indexed token, address indexed caller, uint256 amount, uint256 interval)',
  'event CallerRemoved(address indexed token, address indexed caller)',
  'event AllowanceReplenished(address indexed token, address indexed caller, uint256 allowance, uint256 amountReplenished)',
  'event MinimumRedeemableSharesUpdated(address indexed token, address indexed updater, uint256 previousMinimum, uint256 newMinimum)',
  'event RedeemPaused(address indexed updater, address indexed token)',
  'event RedeemUnpaused(address indexed updater, address indexed token)',
  'event RedeemPauserGranted(address indexed updater, address indexed token, address indexed pauser)',
  'event RedeemPauserRevoked(address indexed updater, address indexed token, address indexed pauser)',
  'event RedeemPolicyIdUpdated(address indexed updater, uint64 previousPolicyId, uint64 newPolicyId)',
  'event TokenRegistered(address indexed token, address indexed caller)',
  'event TokenDeregistered(address indexed token)',
  'event Upgraded(address indexed implementation)',
  'event Initialized(uint64 version)',
]);

/** The first implementation's Created carried no mintId; mints before its upgrade emitted this. */
export const CREATED_V1_EVENT = parseAbi(['event Created(address indexed token, address indexed to, uint256 amount)'])[0];

export const FACTORY_EVENTS_ABI = parseAbi([
  'event B20Created(address indexed token, uint8 indexed variant, string name, string symbol, uint8 decimals, bytes variantEventParams)',
]);

export const POLICY_EVENTS_ABI = parseAbi([
  'event PolicyCreated(uint64 indexed policyId, address indexed creator, uint8 policyType)',
  'event PolicyAdminStaged(uint64 indexed policyId, address indexed currentAdmin, address indexed pendingAdmin)',
  'event PolicyAdminUpdated(uint64 indexed policyId, address indexed previousAdmin, address indexed newAdmin)',
  'event AllowlistUpdated(uint64 indexed policyId, address indexed updater, bool allowed, address[] accounts)',
  'event BlocklistUpdated(uint64 indexed policyId, address indexed updater, bool blocked, address[] accounts)',
  'event CompositePolicyUpdated(uint64 indexed policyId, address indexed updater, uint64[] childPolicyIds)',
]);

const ALL_EVENTS: readonly AbiEvent[] = [...TOKEN_EVENTS_ABI, ...SUPPLY_MANAGER_EVENTS_ABI, ...FACTORY_EVENTS_ABI, ...POLICY_EVENTS_ABI];

/** topic0 of each event name (Created: the current signature; CREATED_V1_TOPIC is the old one). */
export const TOPIC = Object.fromEntries(ALL_EVENTS.map((e) => [e.name, toEventSelector(e)])) as Record<B20EventName, string>;

export const CREATED_V1_TOPIC = toEventSelector(CREATED_V1_EVENT);

/** Every decodable topic0, with the event that decodes it. */
export const EVENT_BY_TOPIC: ReadonlyMap<string, AbiEvent> = new Map<string, AbiEvent>([
  ...ALL_EVENTS.map((e): [string, AbiEvent] => [toEventSelector(e), e]),
  [CREATED_V1_TOPIC, CREATED_V1_EVENT],
]);

/** The policy scopes a B20 token binds a policy to (docs.base.org, b20 policies §3.2), by their id: keccak256 of the name. */
const POLICY_SCOPES = ['TRANSFER_SENDER_POLICY', 'TRANSFER_RECEIVER_POLICY', 'TRANSFER_EXECUTOR_POLICY', 'MINT_RECEIVER_POLICY', 'SEIZE_EXEMPT_POLICY', 'SEIZE_RECEIVER_POLICY'] as const;

export type PolicyScope = (typeof POLICY_SCOPES)[number];
export const POLICY_SCOPE_IDS: Readonly<Record<PolicyScope, string>> = Object.fromEntries(POLICY_SCOPES.map((n) => [n, keccak256(toBytes(n))])) as Record<PolicyScope, string>;
export const POLICY_SCOPE_NAMES: Readonly<Record<string, PolicyScope>> = Object.fromEntries(POLICY_SCOPES.map((n) => [POLICY_SCOPE_IDS[n], n]));
/** The scopes a transfer or a mint checks: a blocklist bound to all four keeps an address from sending,
 * receiving or being minted to. */
export const TRANSFER_GATE_SCOPES: readonly PolicyScope[] = ['TRANSFER_SENDER_POLICY', 'TRANSFER_RECEIVER_POLICY', 'TRANSFER_EXECUTOR_POLICY', 'MINT_RECEIVER_POLICY'];
/** PausableFeature, by ordinal (B20 roles and pause, §3.1). */
export const PAUSABLE_FEATURES = ['TRANSFER', 'MINT', 'BURN', 'SEIZE'] as const;

/** The policy each token binds to each scope now: the latest PolicyUpdated per token and scope, then per
 * scope id the tokens on each policy id (tokens sorted). */
export function policiesInUse(events: readonly { token: string; scope: string; newPolicyId: string; block: number; logIndex: number }[]): Map<string, Map<string, string[]>> {
  const latest = new Map<string, { scope: string; token: string; id: string }>();
  for (const e of [...events].sort((a, b) => a.block - b.block || a.logIndex - b.logIndex)) latest.set(`${e.token}|${e.scope}`, { scope: e.scope, token: e.token, id: e.newPolicyId });
  const out = new Map<string, Map<string, string[]>>();
  for (const { scope, token, id } of latest.values()) {
    const byId = out.get(scope) ?? new Map<string, string[]>();
    byId.set(id, [...(byId.get(id) ?? []), token].sort());
    out.set(scope, byId);
  }
  return out;
}

/** Role ids are keccak256 of the role name (base-std constants), except the default admin's. */
const ROLE_NAMES = ['MINT_ROLE', 'BURN_ROLE', 'BURN_BLOCKED_ROLE', 'SEIZE_ROLE', 'PAUSE_ROLE', 'UNPAUSE_ROLE', 'METADATA_ROLE', 'OPERATOR_ROLE'] as const;

export const ROLE_IDS: Record<'DEFAULT_ADMIN_ROLE' | (typeof ROLE_NAMES)[number], string> = {
  DEFAULT_ADMIN_ROLE: '0x' + '00'.repeat(32),
  ...(Object.fromEntries(ROLE_NAMES.map((n) => [n, keccak256(toBytes(n))])) as Record<(typeof ROLE_NAMES)[number], string>),
};

/** The role's name for its id, or the id itself for a role base-std does not name. */
export function roleName(id: string): string {
  const lower = id.toLowerCase();
  return (Object.entries(ROLE_IDS).find(([, v]) => v === lower)?.[0]) ?? lower;
}
