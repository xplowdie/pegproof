/**
 * The pure part of the control reads (spec 2026-11-10-site-redesign, part B): EIP-1967 slots, token
 * grouping by implementation, the freeze functions present in a contract's bytecode, what kind of key
 * holds a power, role holders from the role events, and the answer it all becomes. No I/O: the reads
 * are scripts/control-facts.ts.
 */
import { keccak256, toFunctionSelector, toHex } from 'viem';
import type { ControlEvidence, Holder } from '../api/src/control.js';
import type { AnswerSource, ControlAnswer } from '../api/src/issuer-facts.js';

/** ERC-1967 storage slots: keccak256 of the label, minus one. */
export const EIP1967 = {
  implementation: '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc',
  admin: '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103',
  beacon: '0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50',
} as const;

/** Functions that pause, freeze, block or take tokens. Verified source, where published, overrides the scan. */
export const FREEZE_SIGNATURES: readonly string[] = [
  'pause()',
  'unpause()',
  'freeze(address)',
  'unfreeze(address)',
  'blacklist(address)',
  'addToBlacklist(address)',
  'addToBlocklist(address)',
  'setBlocklisted(address,bool)',
  'seize(address,uint256)',
  'forceTransfer(address,address,uint256)',
  'forceBurn(address,uint256)',
];

type Hex = `0x${string}`;

/** The address in a storage word (its last 20 bytes); null when the word is zero or empty. */
export function slotAddress(word: Hex): Hex | null {
  const hex = word.slice(2).padStart(64, '0');
  const addr = hex.slice(24);
  return /^0+$/.test(addr) ? null : (`0x${addr.toLowerCase()}` as Hex);
}

/** Tokens by implementation (lower case), in first-seen order; tokens that are no proxy under 'none'. */
export function groupByImplementation(tokens: readonly { address: string; implementation: string | null }[]): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const t of tokens) {
    const key = t.implementation ? t.implementation.toLowerCase() : 'none';
    groups.set(key, [...(groups.get(key) ?? []), t.address]);
  }
  return groups;
}

/** The FREEZE_SIGNATURES whose 4-byte selector is pushed (PUSH4, 0x63) somewhere in the bytecode. */
export function freezeFunctions(bytecode: Hex): string[] {
  const code = bytecode.toLowerCase();
  return FREEZE_SIGNATURES.filter((sig) => code.includes(`63${toFunctionSelector(sig).slice(2)}`));
}

/** No code: one key. A Safe's getThreshold(): a multisig. A TimelockController's getMinDelay(): a timelock. Otherwise unknown. */
export function holderKind(read: { code: Hex; threshold: number | null; minDelay: number | null }): Pick<Holder, 'kind' | 'threshold' | 'delay_s'> {
  if (read.code === '0x') return { kind: 'eoa', threshold: null, delay_s: null };
  if (read.threshold !== null && read.threshold >= 1) return { kind: 'multisig', threshold: read.threshold, delay_s: null };
  if (read.minDelay !== null) return { kind: 'timelock', threshold: null, delay_s: read.minDelay };
  return { kind: 'unknown', threshold: null, delay_s: null };
}

/** Who holds each role now, replaying RoleGranted / RoleRevoked in chain order. */
export function roleHolders(events: readonly { role: string; account: string; granted: boolean; block: number; logIndex: number }[]): Map<string, string[]> {
  const sorted = [...events].sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);
  const roles = new Map<string, Set<string>>();
  for (const e of sorted) {
    const set = roles.get(e.role) ?? new Set<string>();
    if (e.granted) set.add(e.account.toLowerCase());
    else set.delete(e.account.toLowerCase());
    roles.set(e.role, set);
  }
  return new Map([...roles].map(([role, set]) => [role, [...set]]));
}

/** RoleGranted(bytes32,address,address) and RoleRevoked(bytes32,address,address). */
export const ROLE_GRANTED = '0x2f8788117e7eff1d82e926ec794901d17c78024a50270940304540a733656f0d';
export const ROLE_REVOKED = '0xf6391f5c32d9c69d2a47ea670b442974b53935d1edc7fd64eb21e047a839171b';

export type RoleEvent = { role: string; account: string; granted: boolean; block: number; logIndex: number };

/** A RoleGranted / RoleRevoked log as fetchLogs returns it. A log without its block or index stops the
 * read: the replay needs chain order, and a revoke read before its grant would keep a removed holder. */
export function roleEventOf(l: { block: number; logIndex: number; topics: readonly string[] }): RoleEvent {
  if (!Number.isInteger(l.block) || !Number.isInteger(l.logIndex)) throw new Error(`role log without its block or log index (block ${l.block}, index ${l.logIndex})`);
  return { role: l.topics[1]!, account: `0x${l.topics[2]!.slice(26)}`.toLowerCase(), granted: l.topics[0] === ROLE_GRANTED, block: l.block, logIndex: l.logIndex };
}

const UPGRADER_ROLE = keccak256(toHex('UPGRADER_ROLE'));
const DEFAULT_ADMIN_ROLE = `0x${'0'.repeat(64)}`;

/** A UUPS proxy's own upgrader (UPGRADER_ROLE) and admin (DEFAULT_ADMIN_ROLE) now, from its role events. */
export function proxyUpgrader(events: readonly { role: string; account: string; granted: boolean; block: number; logIndex: number }[]): { upgrader: string[]; admin: string[] } {
  const roles = roleHolders(events);
  return { upgrader: roles.get(UPGRADER_ROLE) ?? [], admin: roles.get(DEFAULT_ADMIN_ROLE) ?? [] };
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const REPLACES: Record<Holder['kind'], string> = { eoa: 'one key can replace at once', multisig: 'a multisig can replace at once', timelock: 'a timelock can replace after its delay', unknown: 'a contract not read yet can replace' };

/** "one key (0x2b94…3a87)", "a 4-of-7 multisig (…)", "a timelock with a 2 h delay (…)", "a contract not read yet (…)",
 * and for a proxy whose upgrader is read: "a contract (0x1364…9c08) whose code one key can replace at once (0xe114…721e)". */
export function holderWords(h: Holder, owners: Map<string, number> = new Map()): string {
  const a = short(h.address);
  if (h.upgrader) return `a contract (${a}) whose code ${REPLACES[h.upgrader.kind]} (${short(h.upgrader.address)})`;
  if (h.kind === 'eoa') return `one key (${a})`;
  if (h.kind === 'multisig') return `a ${h.threshold}-signature multisig${owners.has(h.address) ? ` of ${owners.get(h.address)}` : ''} (${a})`;
  if (h.kind === 'timelock') return `a timelock with a ${Math.round((h.delay_s ?? 0) / 3600)} h delay (${a})`;
  return `a contract not read yet (${a})`;
}

/** A contract on bStocks' beacon is one of its stock tokens when its symbol is a ticker with the B suffix
 * (TSLAB, BRK.BB) and it is not the issuer's test token (name "test"). */
export function bstocksToken(t: { symbol: string | null; name: string | null }): boolean {
  if (!t.symbol || !t.name) return false;
  return /^[A-Z0-9.]{1,10}B$/.test(t.symbol) && !/\btest\b/i.test(t.name);
}

const dayWords = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const timesWords = (n: number) => (n === 1 ? 'once' : `${n.toLocaleString('en-US')} times`);

/**
 * Code replacements from Upgraded events: a contract's first event is its deployment, and a later event
 * to the implementation it already has changes nothing. One new implementation rolled out to many
 * contracts is one replacement; `contracts` counts the contracts that moved. `since` is the first event.
 */
export function codeReplacements(events: readonly { contract: string; implementation: string; block: number; logIndex: number; time: string }[]): { replacements: number; contracts: number; since: string | null; last: string | null } {
  const sorted = [...events].sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);
  const current = new Map<string, string>();
  const targets = new Set<string>();
  const moved = new Set<string>();
  let last: string | null = null;
  for (const e of sorted) {
    const c = e.contract.toLowerCase(), impl = e.implementation.toLowerCase();
    const was = current.get(c);
    current.set(c, impl);
    if (was === undefined || was === impl) continue;
    targets.add(impl);
    moved.add(c);
    last = e.time;
  }
  return { replacements: targets.size, contracts: moved.size, since: sorted[0]?.time ?? null, last };
}

/** "Code replaced 2 times since 1 July 2025, on 2 tokens; last on 3 November 2026." or "…: never since 1 July 2025." */
export function usedSince(what: string, n: number, since: string | null, last: string | null, where: string | null): string {
  const from = since ? ` since ${dayWords(since)}` : '';
  if (n === 0 || !last) return `${what}: never${from}.`;
  return `${what} ${timesWords(n)}${from}${where ? `, ${where}` : ''}; last on ${dayWords(last)}.`;
}

/** A paged read that stopped before the head would publish part of a history: stop the pass instead. */
export function assertReachedHead(label: string, nextBlock: number, toBlock: number): void {
  if (nextBlock <= toBlock) throw new Error(`${label}: the read stopped at block ${nextBlock.toLocaleString('en-US')} before block ${toBlock.toLocaleString('en-US')}`);
}

/** Every call of a multicall answered, or a stop naming how many did not: a silent gap would drop a token. */
export function allAnswered<T>(label: string, results: readonly { status: 'success' | 'failure'; result?: unknown }[]): T[] {
  const failed = results.filter((r) => r.status !== 'success').length;
  if (failed) throw new Error(`${label}: ${failed} of ${results.length} calls did not answer`);
  return results.map((r) => r.result as T);
}

/** An answer as the issuer facts store it; a reading (possible not null) must carry a source. */
export function answerFrom(parts: ControlEvidence & { text: string; summary: string; sources: AnswerSource[] }): ControlAnswer {
  if (parts.possible !== null && parts.sources.length === 0) throw new Error(`control answer "${parts.text}": a reading needs a source`);
  if (parts.summary.length > 110) throw new Error(`control answer summary over 110 characters: "${parts.summary}"`);
  return { possible: parts.possible, holders: parts.holders, limit: parts.limit, text: parts.text, summary: parts.summary, sources: parts.sources };
}

export { policiesInUse } from '../b20/src/core/abi.js';
