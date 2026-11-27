/**
 * Which logs the monitor reads and what each is about, shared by the Worker and the rebuild script so
 * both assign every log to the same token.
 */
import { toEventSelector, zeroHash } from 'viem';
import { TOKEN_EVENTS_ABI, TOPIC } from './abi.js';
import type { DecodedLog } from './types.js';
import { FACTORY, POLICY_REGISTRY, SUPPLY_MANAGER } from '../config.js';

/** One log selection: any of the addresses, and per topic position any of the values (null = any). */
export interface LogFilter {
  address: string[];
  topics: (string[] | null)[];
}

const TOKEN_ADMIN_TOPICS = TOKEN_EVENTS_ABI.filter((e) => e.name !== 'Transfer').map((e) => toEventSelector(e));

/** A token's mints, burns and administrative events. Never an empty address list: that would mean any address. */
export function tokenFilters(tokens: readonly string[]): LogFilter[] {
  if (tokens.length === 0) return [];
  const address = [...tokens];
  return [
    { address, topics: [[TOPIC.Transfer], [zeroHash]] },
    { address, topics: [[TOPIC.Transfer], null, [zeroHash]] },
    { address, topics: [TOKEN_ADMIN_TOPICS] },
  ];
}

/**
 * Every filter of the main ingest. The supply manager and the policy registry are read whole, for
 * every token, so a token tracked later already has their history; the registry's history is small.
 */
export function filtersFor(tokens: readonly string[]): LogFilter[] {
  return [
    ...tokenFilters(tokens),
    { address: [SUPPLY_MANAGER, POLICY_REGISTRY], topics: [] },
    { address: [FACTORY], topics: [[TOPIC.B20Created]] },
  ];
}

export const policySubject = (id: string) => `policy:${id}`;

/**
 * What a log is about: the token it names, 'manager' for the supply manager's global acts, a policy,
 * or 'factory' for token creation (no check reads it).
 */
export function subjectOf(d: DecodedLog): string {
  if (d.address === SUPPLY_MANAGER) return d.args.token ? String(d.args.token) : 'manager';
  if (d.address === POLICY_REGISTRY) return policySubject(String(d.args.policyId ?? ''));
  if (d.address === FACTORY) return 'factory';
  return d.address;
}
