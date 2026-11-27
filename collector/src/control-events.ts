/**
 * The events of Robinhood's role registry that record a power being used: blocking an account,
 * pausing every token, replacing the tokens' code, and granting or revoking a role. Read from the
 * registry since its first event; the record of use is built from them (control-record.ts).
 */
import { keccak256, toEventSelector, toHex } from 'viem';

/** Robinhood's role registry: the beacon of all its tokens, their roles, blocks and global pause. */
export const ROLE_REGISTRY = '0xe10b6f6b275de231345c20d14ab812db62151b00';
/** The registry's first event (a role grant, 21 May 2026): nothing about its powers happened before. */
export const REGISTRY_FIRST_BLOCK = 7_662;

export type ControlEventName = 'Blocked' | 'Unblocked' | 'Paused' | 'Unpaused' | 'Upgraded' | 'RoleGranted' | 'RoleRevoked';

const SIGNATURES: Record<ControlEventName, string> = {
  Blocked: 'Blocked(address)',
  Unblocked: 'Unblocked(address)',
  Paused: 'Paused()',
  Unpaused: 'Unpaused()',
  Upgraded: 'Upgraded(address)',
  RoleGranted: 'RoleGranted(bytes32,address,address)',
  RoleRevoked: 'RoleRevoked(bytes32,address,address)',
};

export const CONTROL_TOPICS = Object.fromEntries(
  Object.entries(SIGNATURES).map(([name, sig]) => [name, toEventSelector(sig)])
) as Record<ControlEventName, string>;

const EVENT_OF = new Map(Object.entries(CONTROL_TOPICS).map(([name, topic]) => [topic, name as ControlEventName]));

/** The registry's thirteen roles, as named in its verified source (scripts/control-facts.ts). */
const ROLES = [
  'ADMIN_BURNER_ROLE', 'BEACON_UPGRADER_ROLE', 'BLOCKER_ROLE', 'BURNER_ROLE', 'FACTORY_UPGRADER_ROLE', 'METADATA_UPDATER_ROLE',
  'MINTER_ROLE', 'MULTIPLIER_UPDATER_ROLE', 'ORACLE_PAUSER_ROLE', 'PAUSER_ROLE', 'TOKEN_DEPLOYER_ROLE', 'TOKEN_PAUSER_ROLE',
];
export const ROLE_NAMES: Record<string, string> = {
  ['0x' + '0'.repeat(64)]: 'DEFAULT_ADMIN_ROLE',
  ...Object.fromEntries(ROLES.map((r) => [keccak256(toHex(r)), r])),
};

/** One log as HyperSync returns it. */
export interface HyperLog {
  block_number: number;
  log_index: number;
  transaction_hash: string;
  address: string;
  data: string;
  topic0?: string | null;
  topic1?: string | null;
  topic2?: string | null;
  topic3?: string | null;
}

/** One row of `control_events`. `account` is the blocked account, the role's account or the new implementation. */
export interface ControlEvent {
  tx_hash: string;
  log_index: number;
  block: number;
  ts: string;
  contract: string;
  event: ControlEventName;
  role: string | null;
  account: string | null;
  sender: string | null;
}

const addressOf = (topic: string | null | undefined): string | null => (topic ? `0x${topic.slice(-40)}`.toLowerCase() : null);

/** A registry log as a control event; null for another contract or another event. */
export function decodeControlLog(log: HyperLog, ts: string): ControlEvent | null {
  if (log.address.toLowerCase() !== ROLE_REGISTRY) return null;
  const event = log.topic0 ? EVENT_OF.get(log.topic0.toLowerCase()) : undefined;
  if (!event) return null;
  const roleEvent = event === 'RoleGranted' || event === 'RoleRevoked';
  const roleHash = roleEvent && log.topic1 ? log.topic1.toLowerCase() : null;
  return {
    tx_hash: log.transaction_hash.toLowerCase(),
    log_index: log.log_index,
    block: log.block_number,
    ts,
    contract: ROLE_REGISTRY,
    event,
    role: roleHash ? (ROLE_NAMES[roleHash] ?? roleHash) : null,
    account: event === 'Paused' || event === 'Unpaused' ? null : addressOf(roleEvent ? log.topic2 : log.topic1),
    sender: roleEvent ? addressOf(log.topic3) : null,
  };
}
