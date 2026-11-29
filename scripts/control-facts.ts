/**
 * The control reads (plan 2026-11-10-site-redesign, Task 12): who can create tokens, change the
 * contracts, freeze or take tokens, and set the multiplier, for Robinhood, Ondo, xStocks, bStocks and
 * Coinbase, read from their contracts on every listed token. Read-only: public RPCs (a failed call is retried once,
 * then the pass stops) and HyperSync for role history where roles cannot be enumerated. Role names and
 * the functions they guard come from the verified sources (Blockscout), cited as each answer's source.
 * Reads and prints the answers; --save <file> keeps them, and --write <file> writes them from that file into
 * curated/issuer-facts/{robinhood,ondo,xstocks,bstocks,coinbase}.json without reading the chains again.
 *   HYPERSYNC_TOKEN="$(tr -d '\n' < ~/.config/pegproof/hypersync-token)" npx tsx scripts/control-facts.ts --save <file>
 *   npx tsx scripts/control-facts.ts --write <file>
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http, keccak256, parseAbi, toHex, type Address, type Hex, type PublicClient } from 'viem';
import type { ControlEvidence, Holder } from '../api/src/control.js';
import type { AnswerSource, ControlAnswer, DesignQuestion } from '../api/src/issuer-facts.js';
import { listedTokens } from '../api/src/issuer-lists.js';
import { REGISTRY } from '../api/src/registry.gen.js';
import { fetchLogs, HYPERSYNC_PACING_MS } from '../b20/src/hypersync.js';
import { fetchCoinbaseList, isMinted } from '../b20/src/coinbase.js';
import { B20_START_BLOCK, POLICY_REGISTRY, SUPPLY_MANAGER } from '../b20/src/config.js';
import { POLICY_SCOPE_IDS, TOPIC, TRANSFER_GATE_SCOPES, type PolicyScope } from '../b20/src/core/abi.js';
import { allowanceCheck, rolesCheck } from '../b20/src/core/checks.js';
import { decodeAll } from '../b20/src/core/decode.js';
import type { DecodedLog } from '../b20/src/core/types.js';
import { RH_RPC } from '../registry/src/chains.js';
import { allAnswered, policiesInUse, answerFrom, assertReachedHead, bstocksToken, codeReplacements, EIP1967, freezeFunctions, groupByImplementation, holderKind, holderWords, proxyUpgrader, ROLE_GRANTED as RG, ROLE_REVOKED as RR, roleEventOf, roleHolders, slotAddress, usedSince, type RoleEvent } from './control-facts-core.js';

const DRY = process.argv.includes('--dry-run');
const TODAY = new Date().toISOString().slice(0, 10);
// Base: the B20 monitor's public default (publicnode refused Base from this machine).
const RPC: Record<number, string> = { 1: 'https://ethereum-rpc.publicnode.com', 56: 'https://bsc-rpc.publicnode.com', 4663: RH_RPC, 8453: 'https://mainnet.base.org' };
const CHAIN: Record<number, string> = { 1: 'Ethereum', 56: 'BNB Chain', 4663: 'Robinhood Chain', 8453: 'Base' };
const EXPLORER: Record<number, string> = { 1: 'https://eth.blockscout.com/address/', 56: 'https://bscscan.com/address/', 4663: 'https://robinhoodchain.blockscout.com/address/', 8453: 'https://base.blockscout.com/address/' };
const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11';
const ZERO_ROLE = `0x${'0'.repeat(64)}` as Hex;

const ABI = parseAbi([
  'function implementation() view returns (address)',
  'function owner() view returns (address)',
  'function getThreshold() view returns (uint256)',
  'function getMinDelay() view returns (uint256)',
  'function getRoleMemberCount(bytes32) view returns (uint256)',
  'function getRoleMember(bytes32,uint256) view returns (address)',
  'function minter() view returns (address)',
  'function burner() view returns (address)',
  'function pauser() view returns (address)',
  'function multiplierUpdater() view returns (address)',
  'function sanctionsList() view returns (address)',
  'function ondoRateLimiter() view returns (address)',
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function compliance() view returns (address)',
  'function pauseManager() view returns (address)',
  'function ISSUER_ROLE() view returns (bytes32)',
  'function tokenId() view returns (bytes32)',
  'function operator() view returns (address)',
  'function minimumPauseDuration() view returns (uint256)',
  'function policyAdmin(uint64) view returns (address)',
  'function assetData(address) view returns (uint128 sValue, uint128 pendingSValue, uint256 lastUpdate, uint256 pauseStartTime, uint16 allowedDriftBps, uint48 driftCooldown)',
]);

const clients = new Map<number, PublicClient>();
const client = (chain: number): PublicClient => {
  // Robinhood Chain's public RPC answers no JSON-RPC batch; the others take batches of 50.
  if (!clients.has(chain)) clients.set(chain, createPublicClient({ transport: http(RPC[chain], { timeout: 30_000, retryCount: 0, batch: chain === 4663 ? false : { batchSize: 50 } }) }) as PublicClient);
  return clients.get(chain)!;
};
let calls = 0;
async function once<T>(what: string, f: () => Promise<T>): Promise<T> {
  calls++;
  try {
    return await f();
  } catch (e) {
    console.warn(`${what}: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}; retrying once`);
    await new Promise((r) => setTimeout(r, 2000));
    calls++;
    return f(); // a second failure stops the pass
  }
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const src = (chain: number, contract: string, block: number | null, url = `${EXPLORER[chain]}${contract}`): AnswerSource => ({ url, read_on: TODAY, chain_id: chain, contract: contract.toLowerCase(), block });

const kinds = new Map<string, Pick<Holder, 'kind' | 'threshold' | 'delay_s'>>();
/** A call the contract refused (a revert, or no such function), as opposed to the node refusing the request. */
function isRevert(e: unknown): boolean {
  const m = e instanceof Error ? `${e.name} ${e.message}` : String(e);
  return /ContractFunctionRevertedError|ContractFunctionZeroDataError|execution reverted|returned no data/i.test(m);
}

/** The successes of a multicall, and how many tokens did not answer (named in the text, never dropped silently). */
function answered<T>(res: { status: 'success' | 'failure'; result?: unknown }[]): { values: T[]; failed: number } {
  return { values: res.filter((r) => r.status === 'success').map((r) => r.result as T), failed: res.filter((r) => r.status !== 'success').length };
}

/** "on every token" when all answered, else "on N of M tokens (K did not answer)". */
const coverage = (total: number, failed: number) => (failed === 0 ? 'on every token' : `on ${total - failed} of ${total} tokens (${failed} did not answer)`);

async function holder(chain: number, address: string, role: string): Promise<Holder> {
  const key = `${chain}:${address.toLowerCase()}`;
  if (!kinds.has(key)) {
    const c = client(chain);
    const code = (await once(`code ${short(address)}`, () => c.getCode({ address: address as Address }))) ?? '0x';
    const call = async (fn: 'getThreshold' | 'getMinDelay') => {
      if (code === '0x') return null;
      try {
        return Number(await once(`${fn} ${short(address)}`, () => c.readContract({ address: address as Address, abi: ABI, functionName: fn })));
      } catch (e) {
        // Only the contract refusing the call means "not a Safe" or "not a timelock"; a refused request stops the pass.
        if (isRevert(e)) return null;
        throw e;
      }
    };
    const threshold = await call('getThreshold');
    kinds.set(key, holderKind({ code: code as Hex, threshold, minDelay: threshold === null ? await call('getMinDelay') : null }));
  }
  return { address: address.toLowerCase(), chain_id: chain, role, ...kinds.get(key)! };
}

/**
 * Many holders at once (Ondo's per-token minters): a Safe's getThreshold() and a timelock's getMinDelay()
 * in one multicall each. Inside a multicall a failed call is the contract refusing it; a refused request
 * fails the whole call, which once() retries once and then stops the pass. Without a code read, a holder
 * that is neither stays 'unknown' (it may be a key or another contract).
 */
async function holdersBulk(chain: number, addresses: string[], role: string): Promise<Holder[]> {
  if (addresses.length <= 20) return Promise.all(addresses.map((a) => holder(chain, a, role)));
  const mc = (fn: 'getThreshold' | 'getMinDelay') =>
    once(`${role} ${fn} for ${addresses.length}`, () => client(chain).multicall({ contracts: addresses.map((a) => ({ address: a as Address, abi: ABI, functionName: fn })), allowFailure: true, batchSize: 18_000, multicallAddress: MULTICALL3 }));
  const th = await mc('getThreshold');
  const dl = await mc('getMinDelay');
  return addresses.map((a, i) => {
    const t = th[i]!.status === 'success' ? Number(th[i]!.result) : null;
    const d = dl[i]!.status === 'success' ? Number(dl[i]!.result) : null;
    const kind = t !== null && t >= 1 ? holderKind({ code: '0x60', threshold: t, minDelay: null }) : holderKind({ code: '0x60', threshold: null, minDelay: d });
    return { address: a.toLowerCase(), chain_id: chain, role, ...kind };
  });
}

const who = holderWords;
/** "Two single keys", "One single key": how many distinct keys of a kind. */
function count(hs: Holder[], kind: string): string {
  const n = new Set(hs.map((h) => h.address)).size;
  const words = ['No', 'One', 'Two', 'Three', 'Four', 'Five'];
  return `${words[n] ?? n} ${kind}${n === 1 ? '' : 's'}`;
}

/** Robinhood's minters in one line: plain keys and contracts. */
function rhCreateSummary(hs: Holder[]): string {
  const keys = new Set(hs.filter((h) => h.kind === 'eoa').map((h) => h.address)).size;
  const others = new Set(hs.filter((h) => h.kind !== 'eoa').map((h) => h.address)).size;
  const words = ['no', 'One', 'Two', 'Three', 'Four', 'Five'];
  const k = keys === 1 ? 'One key' : `${words[keys] ?? keys} keys`;
  return `${k}${others ? ` and ${(words[others] ?? String(others)).toLowerCase()} contract${others === 1 ? '' : 's'}` : ''} hold the minter role; the mint has no cap`;
}

/** Each address once; when it holds the power on several chains in different ways, each chain says how. */
function list(hs: Holder[]): string {
  const by = new Map<string, Holder[]>();
  for (const h of hs) by.set(h.address, [...(by.get(h.address) ?? []), h]);
  return [...by.values()]
    .map((g) => {
      const ways = new Set(g.map((h) => who(h)));
      if (ways.size === 1) return who(g[0]!);
      return g.map((h) => `${who(h)} on ${CHAIN[h.chain_id]}`).join(', ');
    })
    .join(', ');
}

/** One slot of every address, 10 at a time (Robinhood Chain) or 50 at a time (one batch elsewhere). */
async function storageAddresses(chain: number, addresses: string[], slot: Hex): Promise<(Hex | null)[]> {
  const c = client(chain);
  const step = chain === 4663 ? 10 : 50;
  const out: (Hex | null)[] = [];
  for (let i = 0; i < addresses.length; i += step) {
    const part = addresses.slice(i, i + step);
    out.push(...(await Promise.all(part.map((a) => once(`slot ${short(a)}`, () => c.getStorageAt({ address: a as Address, slot })).then((w) => (w ? slotAddress(w) : null))))));
  }
  return out;
}

// ---------------------------------------------------------------- Robinhood
const RH_ROLES = ['DEFAULT_ADMIN_ROLE', 'ADMIN_BURNER_ROLE', 'BEACON_UPGRADER_ROLE', 'BLOCKER_ROLE', 'BURNER_ROLE', 'FACTORY_UPGRADER_ROLE', 'METADATA_UPDATER_ROLE', 'MINTER_ROLE', 'MULTIPLIER_UPDATER_ROLE', 'ORACLE_PAUSER_ROLE', 'PAUSER_ROLE', 'TOKEN_DEPLOYER_ROLE', 'TOKEN_PAUSER_ROLE'];
const roleName = (hash: string) => (hash === ZERO_ROLE ? 'DEFAULT_ADMIN_ROLE' : RH_ROLES.find((n) => keccak256(toHex(n)) === hash) ?? hash.slice(0, 10));

/** A contract's RoleGranted / RoleRevoked on Robinhood Chain, through HyperSync, at most 50 pages. */
async function roleEvents(address: string, fromBlock: number, toBlock: number): Promise<RoleEvent[]> {
  const evs: RoleEvent[] = [];
  let next = fromBlock;
  for (let page = 0; page < 50 && next <= toBlock; page++) {
    const r = await fetchLogs({ url: 'https://4663.hypersync.xyz/query', token: process.env.HYPERSYNC_TOKEN!, fromBlock: next, toBlock, filters: [{ address: [address], topics: [[RG, RR]] }] as never, fetchFn: fetch });
    for (const l of r.logs) evs.push(roleEventOf(l));
    next = r.nextBlock;
  }
  // A replay of part of the history could keep a holder whose revoke was not read.
  assertReachedHead(`role events of ${address}`, next, toBlock);
  return evs;
}

/** The role-holding proxies on Robinhood Chain were deployed in October (6 and 9 October): their role events start after this block. */
const RH_PROXY_FROM = 70_000_000;
const upgraders = new Map<string, Holder['upgrader'] | null>();

/** A holder the kind reads leave unknown that is an ERC-1967 proxy: who can replace its code and who can
 * name another, from its own role events. More than one upgrader leaves it as it was. */
async function withUpgrader(h: Holder, toBlock: number): Promise<Holder> {
  if (h.kind !== 'unknown' || h.chain_id !== 4663) return h;
  if (!upgraders.has(h.address)) {
    const [impl] = await storageAddresses(4663, [h.address], EIP1967.implementation);
    let found: Holder['upgrader'] | null = null;
    if (impl) {
      const evs = await roleEvents(h.address, RH_PROXY_FROM, toBlock);
      const { upgrader, admin } = proxyUpgrader(evs);
      if (upgrader.length === 1) {
        const k = await holder(4663, upgrader[0]!, 'UPGRADER_ROLE');
        found = { address: k.address, kind: k.kind, admin: admin.length === 1 ? admin[0]! : null };
      }
      console.log(`proxy ${h.address}: implementation ${impl}, ${evs.length} role events, upgrader ${upgrader.join(', ') || 'none'}, admin ${admin.join(', ') || 'none'}`);
    } else console.log(`holder ${h.address}: no ERC-1967 implementation slot`);
    upgraders.set(h.address, found);
  }
  const u = upgraders.get(h.address);
  return u ? { ...h, upgrader: u } : h;
}

async function robinhood(): Promise<Record<DesignQuestion, ControlAnswer>> {
  const tokens = REGISTRY.map((t) => t.address as string);
  const beacons = await storageAddresses(4663, tokens, EIP1967.beacon);
  const distinct = [...new Set(beacons.map((b) => b ?? 'none'))];
  if (distinct.length !== 1 || distinct[0] === 'none') throw new Error(`Robinhood: expected one beacon for all ${tokens.length} tokens, found ${distinct.join(', ')}`);
  const registry = distinct[0]!;
  const block = Number(await once('rh block', () => client(4663).getBlockNumber()));
  const impl = (await once('rh implementation', () => client(4663).readContract({ address: registry as Address, abi: ABI, functionName: 'implementation' }))) as string;
  const evs = await roleEvents(registry, 0, block);
  const roles = new Map<string, Holder[]>();
  for (const [hash, accts] of roleHolders(evs)) roles.set(roleName(hash), await Promise.all(accts.map((a) => holder(4663, a, roleName(hash)))));
  // One at a time: each proxy is a few HyperSync pages.
  for (const [r, hs] of roles) {
    const read: Holder[] = [];
    for (const h of hs) read.push(await withUpgrader(h, block));
    roles.set(r, read);
  }
  const get = (r: string) => roles.get(r) ?? [];
  console.log(`robinhood: ${tokens.length} tokens, one registry ${registry} (implementation ${impl}), ${evs.length} role events; ${[...roles].map(([r, h]) => `${r} ${h.length}`).join(', ')}`);
  const reg = src(4663, registry, block), stock = src(4663, impl, block);
  const admin = get('DEFAULT_ADMIN_ROLE');
  const adminLine = admin.length ? ` The roles' admin is ${list(admin)}, who can grant any of them.` : '';
  return {
    create: answerFrom({ possible: true, holders: get('MINTER_ROLE'), limit: null, sources: [reg, stock], summary: rhCreateSummary(get('MINTER_ROLE')),
      text: `MINTER_ROLE on Robinhood's role registry: ${list(get('MINTER_ROLE'))}. The token's mint has no cap.${adminLine}` }),
    change: answerFrom({ possible: true, holders: [...get('BEACON_UPGRADER_ROLE'), ...admin], limit: null, sources: [reg], summary: `${count(get('BEACON_UPGRADER_ROLE'), 'single key')} can replace the code of all ${tokens.length} tokens at once`,
      text: `One registry holds the code of all ${tokens.length} tokens; BEACON_UPGRADER_ROLE can replace it at once: ${list(get('BEACON_UPGRADER_ROLE')) || 'no holder now'}.${adminLine} The tokens live on Robinhood Chain, which Robinhood operates; its own upgrade path is not read yet.` }),
    // Stock.adminBurn(from) has no pause or block check; Stock.burn(from) burns from any account that is not blocked.
    freeze: answerFrom({ possible: true, holders: [...get('PAUSER_ROLE'), ...get('TOKEN_PAUSER_ROLE'), ...get('BLOCKER_ROLE'), ...get('ADMIN_BURNER_ROLE'), ...get('BURNER_ROLE')], limit: null, sources: [reg, stock], summary: 'Single keys can pause, block accounts and burn from any account',
      text: `Pause every token: ${list(get('PAUSER_ROLE')) || 'no holder'}; pause one token: ${list(get('TOKEN_PAUSER_ROLE')) || 'no holder'}; block accounts: ${list(get('BLOCKER_ROLE')) || 'no holder'}; burn from any account at any time: ${list(get('ADMIN_BURNER_ROLE')) || 'no holder'}; burn from any account that is not blocked, while not paused: ${list(get('BURNER_ROLE')) || 'no holder'}.` }),
    multiplier: answerFrom({ possible: true, holders: get('MULTIPLIER_UPDATER_ROLE'), limit: null, sources: [reg, stock], summary: 'One key schedules each change',
      text: `MULTIPLIER_UPDATER_ROLE schedules each change: ${list(get('MULTIPLIER_UPDATER_ROLE'))}. pegproof matches every change to a split or a dividend.` }),
  };
}

// ---------------------------------------------------------------- Ondo
const GM_TOKEN_MANAGER: Record<number, Address> = { 1: '0x2c158BC456e027b2AfFCCadF1BDBD9f5fC4c5C8c', 56: '0x91f8Aff3738825e8eB16FC6f6b1A7A4647bDB299' };
/** Ondo's published addresses (docs.ondo.finance/addresses): the oracle of each token's "synthetic shares" multiplier. */
const SYNTHETIC_SHARES_ORACLE: Record<number, Address> = { 1: '0x9BC39DB6fbB44B91a48b8D5A6C208B82B1741bE6', 56: '0xF4Fd8a1B412633e10527454137A29Db7Aa35F15e' };
const ONDO_DOCS: AnswerSource = { url: 'https://docs.ondo.finance/addresses', read_on: TODAY, chain_id: null, contract: null, block: null };
const R = (n: string) => keccak256(toHex(n));

async function enumerable(chain: number, address: string, role: Hex, label: string): Promise<Holder[]> {
  const c = client(chain);
  const n = Number(await once(`${label} count`, () => c.readContract({ address: address as Address, abi: ABI, functionName: 'getRoleMemberCount', args: [role] })));
  const out: Holder[] = [];
  for (let i = 0; i < n; i++) out.push(await holder(chain, (await once(`${label} member`, () => c.readContract({ address: address as Address, abi: ABI, functionName: 'getRoleMember', args: [role, BigInt(i)] }))) as string, label));
  return out;
}

/** The members of a role on a contract that may not enumerate its roles: none when it refuses the call. */
async function enumerableOrNone(chain: number, address: string, role: Hex, label: string): Promise<Holder[]> {
  try {
    return await enumerable(chain, address, role, label);
  } catch (e) {
    if (isRevert(e)) return [];
    throw e;
  }
}

/** A multicall of one view function on many contracts, failures kept as null. */
async function each(chain: number, addresses: readonly string[], functionName: 'owner' | 'tokenId', label: string): Promise<(string | null)[]> {
  const res = await once(label, () => client(chain).multicall({ contracts: addresses.map((a) => ({ address: a as Address, abi: ABI, functionName })), allowFailure: true, batchSize: 18_000, multicallAddress: MULTICALL3 }));
  return res.map((r) => (r.status === 'success' ? String(r.result).toLowerCase() : null));
}

async function ondo(): Promise<Record<DesignQuestion, ControlAnswer>> {
  const perChain: {
    chain: number; block: number; beaconOwners: Holder[]; tokenRoles: Map<string, Holder[]>; gm: Map<string, Holder[]>; tokens: number; noBeacon: number;
    limiter: string; limiterConfigurers: Holder[]; limiterAdmin: Holder[];
    bridges: number; notBridges: number; bridgeOwners: string[]; bridgeOwnerAdmins: Holder[]; messengers: string[];
    oracleSetters: Holder[]; oracleAdmins: Holder[]; inOracle: number; driftBps: number[]; cooldowns: number[]; minPause: number;
  }[] = [];
  let unanswered = 0;
  for (const chain of [1, 56]) {
    const tokens = listedTokens().filter((t) => t.issuer === 'ondo' && t.chain_ids.includes(chain)).map((t) => t.address as string);
    const block = Number(await once(`ondo ${chain} block`, () => client(chain).getBlockNumber()));
    const slots = (await storageAddresses(chain, tokens, EIP1967.beacon)).map((b) => b ?? 'none');
    const beacons = [...new Set(slots)];
    const noBeacon = slots.filter((b) => b === 'none').length;
    const beaconOwners: Holder[] = [];
    for (const b of beacons.filter((x) => x !== 'none')) {
      beaconOwners.push(await holder(chain, (await once('ondo beacon owner', () => client(chain).readContract({ address: b as Address, abi: ABI, functionName: 'owner' }))) as string, 'beacon owner'));
      const impl = (await once('ondo beacon implementation', () => client(chain).readContract({ address: b as Address, abi: ABI, functionName: 'implementation' }))) as string;
      const code = (await once(`code ${short(impl)}`, () => client(chain).getCode({ address: impl as Address }))) ?? '0x';
      console.log(`ondo ${CHAIN[chain]}: beacon ${b}: ${slots.filter((x) => x === b).length} tokens, implementation ${impl}, code ${(code.length - 2) / 2} B`);
    }
    // Roles on every token, in one multicall per role: counts, then the members.
    const tokenRoles = new Map<string, Holder[]>();
    for (const name of ['DEFAULT_ADMIN_ROLE', 'MINTER_ROLE', 'BURNER_ROLE', 'CONFIGURER_ROLE']) {
      const role = name === 'DEFAULT_ADMIN_ROLE' ? ZERO_ROLE : R(name);
      const counts = await once(`ondo ${chain} ${name} counts`, () => client(chain).multicall({ contracts: tokens.map((t) => ({ address: t as Address, abi: ABI, functionName: 'getRoleMemberCount' as const, args: [role] as const })), allowFailure: true, batchSize: 18_000, multicallAddress: MULTICALL3 }));
      const noAnswer = counts.filter((c) => c.status !== 'success').length;
      if (noAnswer) console.log(`ondo ${CHAIN[chain]}: ${name}: ${noAnswer} of ${tokens.length} tokens did not answer`);
      unanswered += noAnswer;
      const asks = tokens.flatMap((t, i) => Array.from({ length: counts[i]!.status === 'success' ? Number(counts[i]!.result) : 0 }, (_, j) => ({ address: t as Address, abi: ABI, functionName: 'getRoleMember' as const, args: [role, BigInt(j)] as const })));
      const members = asks.length ? await once(`ondo ${chain} ${name} members`, () => client(chain).multicall({ contracts: asks, allowFailure: true, batchSize: 18_000, multicallAddress: MULTICALL3 })) : [];
      const set = [...new Set(members.filter((m) => m.status === 'success').map((m) => String(m.result).toLowerCase()))];
      tokenRoles.set(name, await holdersBulk(chain, set, `token ${name}`));
    }
    const gm = new Map<string, Holder[]>();
    for (const name of ['DEFAULT_ADMIN_ROLE', 'ADMIN_MINT_ROLE', 'ATTESTATION_SIGNER_ROLE', 'CONFIGURER_ROLE', 'PAUSER_ROLE']) gm.set(name, await enumerable(chain, GM_TOKEN_MANAGER[chain]!, name === 'DEFAULT_ADMIN_ROLE' ? ZERO_ROLE : R(name), `manager ${name}`));
    // The rate limits live in OndoRateLimiter (verified source): CONFIGURER_ROLE sets them, its admin grants that role.
    const limiter = ((await once('ondo rate limiter', () => client(chain).readContract({ address: GM_TOKEN_MANAGER[chain]!, abi: ABI, functionName: 'ondoRateLimiter' }))) as string).toLowerCase();
    const limiterConfigurers = await enumerable(chain, limiter, R('CONFIGURER_ROLE'), 'rate limiter CONFIGURER_ROLE');
    const limiterAdmin = await enumerable(chain, limiter, ZERO_ROLE, 'rate limiter DEFAULT_ADMIN_ROLE');
    // The other minters that answer tokenId() and owner() are bridge contracts (OndoOFT, verified on Ethereum):
    // they mint only for their Messenger (storage slot 1), and their owner can name another Messenger.
    const others = tokenRoles.get('MINTER_ROLE')!.filter((h) => h.kind === 'unknown').map((h) => h.address);
    const [ids, owners] = [await each(chain, others, 'tokenId', `ondo ${chain} bridge tokenId`), await each(chain, others, 'owner', `ondo ${chain} bridge owner`)];
    const bridges = others.filter((_, i) => ids[i] !== null && owners[i] !== null);
    const bridgeOwners = [...new Set(owners.filter((o, i) => o !== null && ids[i] !== null) as string[])];
    const bridgeOwnerAdmins: Holder[] = [];
    for (const o of bridgeOwners) bridgeOwnerAdmins.push(...(await enumerableOrNone(chain, o, ZERO_ROLE, 'bridge owner DEFAULT_ADMIN_ROLE')));
    const messengers = [...new Set((await storageAddresses(chain, bridges, `0x${'0'.repeat(63)}1` as Hex)).map((m) => m ?? 'none'))];
    // The multiplier: Ondo's SyntheticSharesOracle (verified source). SETTER_ROLE only raises a value, within each
    // token's drift per cooldown; DEFAULT_ADMIN_ROLE sets any value through a corporate-action pause, and the limits.
    const oracle = SYNTHETIC_SHARES_ORACLE[chain]!;
    const oracleSetters = await enumerable(chain, oracle, R('SETTER_ROLE'), 'oracle SETTER_ROLE');
    const oracleAdmins = await enumerable(chain, oracle, ZERO_ROLE, 'oracle DEFAULT_ADMIN_ROLE');
    const minPause = Number(await once('oracle minimum pause', () => client(chain).readContract({ address: oracle, abi: ABI, functionName: 'minimumPauseDuration' })));
    const assets = await once(`ondo ${chain} oracle assets`, () => client(chain).multicall({ contracts: tokens.map((t) => ({ address: oracle, abi: ABI, functionName: 'assetData' as const, args: [t as Address] as const })), allowFailure: true, batchSize: 18_000, multicallAddress: MULTICALL3 }));
    const held = assets.filter((a) => a.status === 'success' && (a.result as readonly unknown[])[0] !== 0n).map((a) => a.result as readonly [bigint, bigint, bigint, bigint, number, number]);
    const driftBps = [...new Set(held.map((a) => Number(a[4])))].sort((x, y) => x - y);
    const cooldowns = [...new Set(held.map((a) => Number(a[5])))].sort((x, y) => x - y);
    console.log(`ondo ${CHAIN[chain]}: ${tokens.length} tokens, beacons ${beacons.join(', ')}, token roles ${[...tokenRoles].map(([r, h]) => `${r} ${h.length}`).join(', ')}, manager roles ${[...gm].map(([r, h]) => `${r} ${h.length}`).join(', ')}; rate limiter ${limiter}: configurers ${limiterConfigurers.length}, admin ${limiterAdmin.length}; bridges ${bridges.length} of ${others.length} unread minters, owners ${bridgeOwners.join(', ')}, messengers ${messengers.join(', ')}; oracle holds ${held.length} of ${tokens.length}, drift ${driftBps.join('/')} bps per ${cooldowns.join('/')} s`);
    perChain.push({ chain, block, beaconOwners, tokenRoles, gm, tokens: tokens.length, noBeacon, limiter, limiterConfigurers, limiterAdmin, bridges: bridges.length, notBridges: others.length - bridges.length, bridgeOwners, bridgeOwnerAdmins, messengers, oracleSetters, oracleAdmins, inOracle: held.length, driftBps, cooldowns, minPause });
  }
  const all = (f: (p: (typeof perChain)[number]) => Holder[]) => perChain.flatMap(f);
  const sources = perChain.flatMap((p) => [src(p.chain, GM_TOKEN_MANAGER[p.chain]!, p.block)]);
  const chains = perChain.map((p) => `${CHAIN[p.chain]} (${p.tokens} tokens)`).join(' and ');
  const signers = all((p) => p.gm.get('ATTESTATION_SIGNER_ROLE')!), adminMint = all((p) => p.gm.get('ADMIN_MINT_ROLE')!), gmAdmin = all((p) => p.gm.get('DEFAULT_ADMIN_ROLE')!);
  const limiterConfigurers = all((p) => p.limiterConfigurers), limiterAdmin = all((p) => p.limiterAdmin);
  const otherMinters = all((p) => p.tokenRoles.get('MINTER_ROLE')!.filter((h) => h.address !== GM_TOKEN_MANAGER[p.chain]!.toLowerCase()));
  const knownOther = otherMinters.filter((h) => h.kind !== 'unknown');
  const bridges = perChain.reduce((n, p) => n + p.bridges, 0), notBridges = perChain.reduce((n, p) => n + p.notBridges, 0);
  const perChainWords = (f: (p: (typeof perChain)[number]) => string[]) => perChain.map((p) => `${f(p).map(short).join(', ')} on ${CHAIN[p.chain]}`).join(', ');
  const bridgeLine = bridges
    ? ` ${bridges} bridge contracts, one per token (OndoOFT, verified on Ethereum), mint tokens arriving from another chain through Ondo's Messenger (${perChainWords((p) => p.messengers)}); their owner (${perChainWords((p) => p.bridgeOwners)}) can name another Messenger, and its admin is ${list(all((p) => p.bridgeOwnerAdmins)) || 'not read yet'}. The bridges' message checks (LayerZero's settings and the other chains) are not read yet.`
    : '';
  const othersLine = `${knownOther.length ? ` The tokens' MINTER_ROLE is also held by ${list(knownOther)}.` : ''}${bridgeLine}${notBridges ? ` ${notBridges} other holders of MINTER_ROLE are not read yet.` : ''}`;
  const registrarLine = limiterConfigurers.some((h) => h.kind === 'unknown') ? " On Ethereum, the contracts among them are token registrars (verified source), which set the limits of each new token as the factory creates it; BNB Chain's are not read yet." : '';
  const oracleSetters = all((p) => p.oracleSetters), oracleAdmins = all((p) => p.oracleAdmins);
  const bps = [...new Set(perChain.flatMap((p) => p.driftBps))].sort((x, y) => x - y), cooldowns = [...new Set(perChain.flatMap((p) => p.cooldowns))];
  const pct = (b: number) => `${b / 100}%`;
  const driftWords = bps.length ? `by at most ${bps.length === 1 ? pct(bps[0]!) : `${pct(bps[0]!)} to ${pct(bps[bps.length - 1]!)}`} per ${cooldowns.length === 1 && cooldowns[0]! % 3600 === 0 ? `${cooldowns[0]! / 3600} hours` : 'cooldown set per token'}` : 'within limits set per token';
  const minPauses = [...new Set(perChain.map((p) => p.minPause))];
  return {
    // One bridge stays an unread holder: its owner's keys do not cover the message checks or the other chains.
    create: answerFrom({ possible: true, holders: [...signers, ...adminMint, ...knownOther, ...otherMinters.filter((h) => h.kind === 'unknown').slice(0, 1)], limit: { text: 'per-user and per-token rate limits', changers: [...limiterConfigurers, ...limiterAdmin, ...gmAdmin] }, sources: [...sources, ...perChain.map((p) => src(p.chain, p.limiter, p.block))],
      summary: 'Quotes signed by one key, within rate limits; the bridge contracts are not fully read',
      text: `Through GMTokenManager: against a quote signed by ${list(signers)}, within per-user and per-token rate limits kept in OndoRateLimiter (${perChainWords((p) => [p.limiter])}). CONFIGURER_ROLE there can change them: ${list(limiterConfigurers)}.${registrarLine} The rate limiter's admin can grant that role: ${list(limiterAdmin)}. The manager's admin can replace the rate limiter: ${list(gmAdmin)}. Without a quote: ${list(adminMint)}.${othersLine} Read on ${chains}; Robinhood Chain not read.${unanswered ? ` ${unanswered} role reads did not answer.` : ''}` }),
    change: answerFrom({ possible: true, holders: all((p) => [...p.beaconOwners, ...p.tokenRoles.get('DEFAULT_ADMIN_ROLE')!]), limit: null, sources, summary: 'Code and roles sit behind timelocks with a 2-hour delay',
      text: `The tokens' beacons and their role admin: ${list(all((p) => [...p.beaconOwners, ...p.tokenRoles.get('DEFAULT_ADMIN_ROLE')!]))}.${perChain.some((p) => p.noBeacon) ? ` ${perChain.map((p) => `${p.noBeacon} of ${p.tokens} tokens on ${CHAIN[p.chain]}`).join(' and ')} are not behind a beacon; how they change is not read yet.` : ''} Read on ${chains}; Robinhood Chain not read.` }),
    freeze: answerFrom({ possible: true, holders: [...all((p) => p.gm.get('PAUSER_ROLE')!), ...all((p) => p.tokenRoles.get('BURNER_ROLE')!), ...all((p) => p.tokenRoles.get('CONFIGURER_ROLE')!)], limit: null, sources, summary: 'A multisig needing one signature can pause minting and redemptions',
      text: `Pause minting and redemptions: ${list(all((p) => p.gm.get('PAUSER_ROLE')!))}; burn from any account (BURNER_ROLE): ${list(all((p) => p.tokenRoles.get('BURNER_ROLE')!)) || 'no holder'}; set the compliance contract that can block transfers (CONFIGURER_ROLE): ${list(all((p) => p.tokenRoles.get('CONFIGURER_ROLE')!)) || 'no holder'}.` }),
    // The verified token contract (GMToken) has no multiplier and the token manager does not read the oracle
    // (verified GMTokenManager): the oracle is the only place the multiplier is kept on-chain (maintainer 11-26: once
    // that is read, a drift limit only multisigs can change counts as for any limit).
    multiplier: answerFrom({ possible: true, holders: [...oracleSetters, ...oracleAdmins], limit: { text: `each update only raises the value, ${driftWords}`, changers: oracleAdmins }, sources: [ONDO_DOCS, ...perChain.map((p) => src(p.chain, SYNTHETIC_SHARES_ORACLE[p.chain]!, p.block))],
      summary: `One key raises it within a daily limit; ${oracleAdmins.every((h) => h.kind === 'multisig') ? 'multisigs' : 'its admin'} set any value and the limits`,
      text: `Ondo's token contract (GMToken, verified source) has no multiplier of its own; Ondo publishes each token's multiplier in its SyntheticSharesOracle (${perChainWords((p) => [SYNTHETIC_SHARES_ORACLE[p.chain]!.toLowerCase()])}), which holds ${perChain.map((p) => `${p.inOracle} of the ${p.tokens} tokens on ${CHAIN[p.chain]}`).join(' and ')}; the others have no multiplier on-chain on that chain. SETTER_ROLE can only raise a token's value, ${driftWords}: ${list(oracleSetters)}. DEFAULT_ADMIN_ROLE sets any value through a corporate-action pause of at least ${minPauses.length === 1 ? `${minPauses[0]! / 60} minutes` : 'a set time'}, and sets those limits: ${list(oracleAdmins)}.` }),
  };
}

// ---------------------------------------------------------------- xStocks
async function xstocks(): Promise<Record<DesignQuestion, ControlAnswer>> {
  const per: { chain: number; block: number; roles: Map<string, Holder[]>; tokens: number; failed: Map<string, number>; sanctions: string[]; impls: string[] }[] = [];
  const listNames = new Map<string, string>();
  const listCodes = new Set<string>();
  for (const chain of [1, 56]) {
    const tokens = listedTokens().filter((t) => t.issuer === 'xstocks' && t.chain_ids.includes(chain)).map((t) => t.address as string);
    const block = Number(await once(`xstocks ${chain} block`, () => client(chain).getBlockNumber()));
    // Every token's implementation, grouped; each group's code is scanned for the freeze functions.
    const implSlots = await storageAddresses(chain, tokens, EIP1967.implementation);
    const groups = groupByImplementation(tokens.map((t, i) => ({ address: t, implementation: implSlots[i] ?? null })));
    for (const [impl, members] of groups) {
      const code = impl === 'none' ? '0x' : ((await once(`code ${short(impl)}`, () => client(chain).getCode({ address: impl as Address }))) ?? '0x');
      console.log(`xstocks ${CHAIN[chain]}: implementation ${impl}: ${members.length} tokens, code ${(code.length - 2) / 2} B, freeze functions [${freezeFunctions(code as Hex).join(' ')}]`);
    }
    const admins = [...new Set((await storageAddresses(chain, tokens, EIP1967.admin)).filter((x): x is Hex => x !== null))];
    const roles = new Map<string, Holder[]>();
    const failed = new Map<string, number>();
    for (const fn of ['owner', 'minter', 'burner', 'pauser', 'multiplierUpdater', 'sanctionsList'] as const) {
      const res = answered<string>(await once(`xstocks ${chain} ${fn}`, () => client(chain).multicall({ contracts: tokens.map((t) => ({ address: t as Address, abi: ABI, functionName: fn })), allowFailure: true, batchSize: 18_000, multicallAddress: MULTICALL3 })));
      failed.set(fn, res.failed);
      const set = [...new Set(res.values.map((v) => String(v).toLowerCase()))];
      roles.set(fn, fn === 'sanctionsList' ? set.map((a) => ({ address: a, chain_id: chain, role: fn, kind: 'unknown' as const, threshold: null, delay_s: null })) : await Promise.all(set.map((a) => holder(chain, a, fn))));
    }
    const adminOwners: Holder[] = [];
    for (const a of admins) adminOwners.push(await holder(chain, (await once('xstocks proxy admin owner', () => client(chain).readContract({ address: a, abi: ABI, functionName: 'owner' }))) as string, 'proxy admin owner'));
    roles.set('proxyAdminOwner', adminOwners);
    // The sanctions list (verified source SanctionsList, on Ethereum): only its owner() adds and removes
    // addresses. Elsewhere the same reading holds only for the same code, checked below.
    const listOwners: Holder[] = [];
    for (const l of roles.get('sanctionsList')!) {
      const code = (await once('xstocks sanctions list code', () => client(chain).getCode({ address: l.address as Address }))) ?? '0x';
      listCodes.add(keccak256(code));
      listOwners.push(await holder(chain, (await once('xstocks sanctions list owner', () => client(chain).readContract({ address: l.address as Address, abi: ABI, functionName: 'owner' }))) as string, 'sanctions list owner'));
      listNames.set(l.address, (await once('xstocks sanctions list name', () => client(chain).readContract({ address: l.address as Address, abi: ABI, functionName: 'name' }))) as string);
    }
    roles.set('sanctionsOwner', listOwners);
    console.log(`xstocks ${CHAIN[chain]}: ${tokens.length} tokens, ${groups.size} implementation group(s), ${admins.length} proxy admin(s); ${[...roles].map(([r, h]) => `${r} ${h.length}${failed.get(r) ? ` (${failed.get(r)} failed)` : ''}`).join(', ')}`);
    per.push({ chain, block, roles, tokens: tokens.length, failed, sanctions: roles.get('sanctionsList')!.map((h) => h.address), impls: [...groups.keys()] });
  }
  if (listCodes.size !== 1) throw new Error(`xStocks: the sanctions list contracts have ${listCodes.size} different codes; the verified source covers one`);
  const all = (r: string) => per.flatMap((p) => p.roles.get(r)!);
  const on = (fn: string) => {
    const total = per.reduce((n, p) => n + p.tokens, 0);
    return coverage(total, per.reduce((n, p) => n + (p.failed.get(fn) ?? 0), 0));
  };
  const sources = per.map((p) => src(p.chain, listedTokens().find((t) => t.issuer === 'xstocks' && t.chain_ids.includes(p.chain))!.address as string, p.block));
  const chains = `${per.map((p) => `${CHAIN[p.chain]} (${p.tokens} tokens)`).join(' and ')}, the chains on the list pegproof copies; other chains xStocks uses are not read`;
  const implLine = `${[...new Set(per.flatMap((p) => p.impls))].length} token implementations`;
  return {
    create: answerFrom({ possible: true, holders: all('minter'), limit: null, sources, summary: `One key mints ${on('minter')}; no cap read`, text: `minter() ${on('minter')}: ${list(all('minter'))}. No cap read in the token. Read on ${chains}.` }),
    change: answerFrom({ possible: true, holders: [...all('proxyAdminOwner'), ...all('owner')], limit: null, sources, summary: 'A multisig needing 2 signatures owns the code and the roles',
      text: `Proxy admin owner (${implLine}): ${list(all('proxyAdminOwner'))}; token owner ${on('owner')}, who sets the minter, burner, pauser and updater: ${list(all('owner'))}. Read on ${chains}.` }),
    // BackedToken.burn: the burner can burn only its own tokens or the contract's (redemptions), so it takes nothing.
    freeze: answerFrom({ possible: true, holders: [...all('pauser'), ...all('sanctionsOwner')], limit: null, sources: [...sources, ...per.flatMap((p) => p.sanctions.map((a) => src(p.chain, a, p.block)))], summary: `A multisig pauses; ${all('sanctionsOwner').every((h) => h.kind === 'eoa') ? count(all('sanctionsOwner'), 'single key').toLowerCase() : 'its owner'} keeps the sanctions list that blocks addresses`,
      text: `Pause ${on('pauser')}: ${list(all('pauser'))}. Transfers to and from addresses on the sanctions list contract at ${[...new Set(per.flatMap((p) => p.sanctions))].map((a) => `${short(a)} (it names itself "${listNames.get(a)}")`).join(', ')} are blocked; its owner adds and removes addresses: ${list(all('sanctionsOwner'))}. The burner can burn only its own tokens. Read on ${chains}.` }),
    multiplier: answerFrom({ possible: true, holders: all('multiplierUpdater'), limit: null, sources, summary: `One key updates it ${on('multiplierUpdater')}`, text: `multiplierUpdater() ${on('multiplierUpdater')}: ${list(all('multiplierUpdater'))}. Read on ${chains}.` }),
  };
}

// ---------------------------------------------------------------- bStocks
// The issuer publishes no address list (spec 2026-11-18-record-of-use, the maintainer's answer 1: as Bitquery does).
// Found on chain from one lead, the upgrade key 0x4333…0d0c: the one beacon it owns, and the contracts
// created on that beacon (their BeaconUpgraded events), read through HyperSync on BNB Chain.
const BSTOCKS_BEACON = '0x156d6dce9a4f6139a3406f1f021f1a4880de93a3';
const BSTOCKS_BEACON_FROM = 100_899_332;
const BEACON_UPGRADED = '0x1cf3b03a6cf19fa2baba4df148e9dcabedea7f8a5c07840e207e5c089be95d3e';
const OPS_ROLE = keccak256(toHex('OPS_ROLE'));
/** Code verified with an exact match (Sourcify and BscScan, read 2026-11-26): what each contract can do is
 * stated from these sources only, and only while the tokens still point to this code. */
const BSTOCKS_VERIFIED = {
  token: '0xcfed6c4679297ea4889f8183bc057b4a86c64e46', // SecuritiesToken, the beacon's implementation
  pauseManager: '0x9fc74be63f3589485b2423984a7a0557e0cf700a', // PauseManager
  compliance: '0x53dba7aabde774787a1f57236b235567da8e14f4', // Compliance
} as const;
/** The implementations behind the ISSUER_ROLE contracts (ERC-1967 proxies), verified on Sourcify:
 * OperatorWallet mints for its operator and owner, and its owner can send any call through it;
 * BurnWallet only burns the tokens it holds, for its owner. */
const BSTOCKS_WALLETS: Record<string, 'OperatorWallet' | 'BurnWallet'> = {
  '0xd00eb2a87e7b699b75be975c2edae47d36cf07dd': 'OperatorWallet',
  '0x72f6389c01bffce7698fa5135cbf75191fe56d17': 'BurnWallet',
};
const codeSrc = (a: string, block: number) => src(56, a, block, `${EXPLORER[56]}${a}#code`);

interface FoundOnChain {
  found: { method: string; chain_id: number; read_on: string; block: number; tokens: number };
  list: { method: string; read_on: string; block: number; tokens: { address: string; symbol: string; name: string }[] };
}
const extras = new Map<string, FoundOnChain>();

/** The one value every token answered, or a stop: the read assumes the tokens share their set-up. */
function one(values: unknown[], what: string): string {
  const set = new Set(values.map((v) => String(v).toLowerCase()));
  if (set.size !== 1) throw new Error(`bStocks: expected one ${what} for every token, found ${[...set].join(', ')}`);
  return [...set][0]!;
}

async function bstocks(): Promise<Record<DesignQuestion, ControlAnswer>> {
  const c = client(56);
  const block = Number(await once('bnb block', () => c.getBlockNumber()));
  const owner = ((await once('beacon owner', () => c.readContract({ address: BSTOCKS_BEACON, abi: ABI, functionName: 'owner' }))) as string).toLowerCase();
  const created: string[] = [];
  let next = BSTOCKS_BEACON_FROM;
  for (let page = 0; page < 50 && next <= block; page++) {
    const r = await fetchLogs({ url: 'https://56.hypersync.xyz/query', token: process.env.HYPERSYNC_TOKEN!, fromBlock: next, toBlock: block, filters: [{ topics: [[BEACON_UPGRADED], [`0x${BSTOCKS_BEACON.slice(2).padStart(64, '0')}`]] }] as never, fetchFn: fetch });
    for (const l of r.logs) if (!created.includes(l.address)) created.push(l.address);
    next = r.nextBlock;
  }
  assertReachedHead('bStocks contracts on the beacon', next, block);
  const mc = (fn: 'name' | 'symbol' | 'compliance' | 'pauseManager') =>
    once(`bStocks ${fn} for ${created.length}`, () => c.multicall({ contracts: created.map((a) => ({ address: a as Address, abi: ABI, functionName: fn })), allowFailure: true, batchSize: 18_000, multicallAddress: MULTICALL3 }));
  const names = allAnswered<string>('bStocks name', await mc('name')), symbols = allAnswered<string>('bStocks symbol', await mc('symbol'));
  // compliance() and pauseManager() may fail on a contract that is not a stock token; one() checks the kept ones.
  const [compliances, pausers] = [await mc('compliance'), await mc('pauseManager')];
  const kept = created
    .map((address, i) => ({ address, symbol: symbols[i]!, name: names[i]!, compliance: compliances[i]!.result, pauser: pausers[i]!.result }))
    .filter((t) => bstocksToken(t));
  const compliance = one(kept.map((t) => t.compliance), 'compliance contract');
  const pauseManager = one(kept.map((t) => t.pauser), 'pause manager');
  const issuerRole = (await once('ISSUER_ROLE', () => c.readContract({ address: kept[0]!.address as Address, abi: ABI, functionName: 'ISSUER_ROLE' }))) as Hex;
  // Every token's members of a role, in one multicall per step; they must be the same on every token.
  const membersOnAll = async (role: Hex, label: string): Promise<string[]> => {
    const counts = await once(`${label} counts`, () => c.multicall({ contracts: kept.map((t) => ({ address: t.address as Address, abi: ABI, functionName: 'getRoleMemberCount', args: [role] })), allowFailure: false, batchSize: 18_000, multicallAddress: MULTICALL3 }));
    const calls = kept.flatMap((t, i) => Array.from({ length: Number(counts[i]) }, (_, j) => ({ address: t.address as Address, abi: ABI, functionName: 'getRoleMember' as const, args: [role, BigInt(j)] as const })));
    const members = await once(`${label} members`, () => c.multicall({ contracts: calls, allowFailure: false, batchSize: 18_000, multicallAddress: MULTICALL3 }));
    let k = 0;
    const per = kept.map((_, i) => Array.from({ length: Number(counts[i]) }, () => String(members[k++]).toLowerCase()).sort().join(','));
    return one(per, `${label} set`).split(',').filter(Boolean);
  };
  const issuers = await Promise.all((await membersOnAll(issuerRole, 'ISSUER_ROLE')).map((a) => holder(56, a, 'ISSUER_ROLE')));
  const tokenAdmin = await Promise.all((await membersOnAll(ZERO_ROLE, 'DEFAULT_ADMIN_ROLE')).map((a) => holder(56, a, 'DEFAULT_ADMIN_ROLE')));
  const upgrader = await holder(56, owner, 'beacon owner');
  const pmOps = await enumerable(56, pauseManager, OPS_ROLE, 'pause manager OPS_ROLE');
  const pmAdmin = await enumerable(56, pauseManager, ZERO_ROLE, 'pause manager DEFAULT_ADMIN_ROLE');
  const listOps = await enumerable(56, compliance, OPS_ROLE, 'compliance OPS_ROLE');
  const listAdmin = await enumerable(56, compliance, ZERO_ROLE, 'compliance DEFAULT_ADMIN_ROLE');
  const listCompliance = await enumerable(56, compliance, R('COMPLIANCE_ROLE'), 'compliance COMPLIANCE_ROLE');
  const tokenImpl = ((await once('bStocks beacon implementation', () => c.readContract({ address: BSTOCKS_BEACON, abi: ABI, functionName: 'implementation' }))) as string).toLowerCase();
  const verified = tokenImpl === BSTOCKS_VERIFIED.token && pauseManager === BSTOCKS_VERIFIED.pauseManager && compliance === BSTOCKS_VERIFIED.compliance;
  // The ISSUER_ROLE holders that are contracts: which verified wallet runs behind each proxy, its keys, and
  // who can replace its code (the ERC-1967 admin slot). An unknown implementation stays not read.
  const wallets: { address: string; kind: 'OperatorWallet' | 'BurnWallet'; owner: Holder; operator: Holder | null; upgrader: Holder }[] = [];
  for (const h of issuers.filter((x) => x.kind === 'unknown')) {
    const [impl] = await storageAddresses(56, [h.address], EIP1967.implementation);
    const kind = impl ? BSTOCKS_WALLETS[impl.toLowerCase()] : undefined;
    if (!kind) continue;
    const [admin] = await storageAddresses(56, [h.address], EIP1967.admin);
    if (!admin) continue;
    const ownerAddr = (await once('bStocks wallet owner', () => c.readContract({ address: h.address as Address, abi: ABI, functionName: 'owner' }))) as string;
    const operatorAddr = kind === 'OperatorWallet' ? ((await once('bStocks wallet operator', () => c.readContract({ address: h.address as Address, abi: ABI, functionName: 'operator' }))) as string) : null;
    wallets.push({ address: h.address, kind, owner: await holder(56, ownerAddr, `${kind} owner`), operator: operatorAddr ? await holder(56, operatorAddr, `${kind} operator`) : null, upgrader: await holder(56, admin, `${kind} proxy admin`) });
  }
  const directIssuers = issuers.filter((h) => !wallets.some((w) => w.address === h.address));
  const unreadIssuers = directIssuers.filter((h) => h.kind === 'unknown');
  const opWallets = wallets.filter((w) => w.kind === 'OperatorWallet'), burnWallets = wallets.filter((w) => w.kind === 'BurnWallet');
  const n = kept.length;
  console.log(`bstocks: ${created.length} contracts on beacon ${BSTOCKS_BEACON}, ${n} kept; compliance ${compliance}, pause manager ${pauseManager}; ISSUER_ROLE ${issuers.length}, admin ${tokenAdmin.length}; token implementation ${tokenImpl} (verified code: ${verified}); wallets ${wallets.map((w) => `${w.kind} ${w.address} owner ${w.owner.address} operator ${w.operator?.address ?? '-'} proxy admin ${w.upgrader.address}`).join('; ') || 'none'}; COMPLIANCE_ROLE ${listCompliance.length}`);
  const method = `Contracts created on the beacon ${short(BSTOCKS_BEACON)}, whose owner is ${short(owner)}, named with a ticker and a B suffix, whose compliance() is ${short(compliance)}; the issuer's test token is left out.`;
  extras.set('bstocks', {
    found: { method, chain_id: 56, read_on: TODAY, block, tokens: n },
    list: { method, read_on: TODAY, block, tokens: kept.map((t) => ({ address: t.address, symbol: t.symbol!, name: t.name!.trim() })) },
  });
  const beacon = src(56, BSTOCKS_BEACON, block), token = src(56, kept[0]!.address, block), pm = src(56, pauseManager, block), listSrc = src(56, compliance, block);
  const keyWords = (hs: Holder[]) => (hs.every((h) => h.kind === 'eoa') ? count(hs, 'single key') : `${hs.length} accounts`);
  const walletAdmins = [...new Map(wallets.map((w) => [w.upgrader.address, w.upgrader])).values()];
  const walletWords = [
    ...opWallets.map((w) => `an operator wallet (${short(w.address)}, verified OperatorWallet) through which its operator, ${list([w.operator!])}, and its owner, ${list([w.owner])}, mint`),
    ...burnWallets.map((w) => `a burn wallet (${short(w.address)}, verified BurnWallet), which can only burn the tokens it holds, for its owner, ${list([w.owner])}`),
  ];
  const walletLine = wallets.length ? ` The wallets are proxies whose code ${list(walletAdmins)} can replace at once.` : '';
  const mintKeys = [...directIssuers, ...opWallets.flatMap((w) => [w.operator!, w.owner]), ...walletAdmins, ...tokenAdmin];
  const createAnswer = verified && wallets.length
    ? answerFrom({ possible: true, holders: mintKeys, limit: null, sources: [token, codeSrc(BSTOCKS_VERIFIED.token, block), ...wallets.map((w) => src(56, w.address, block))],
      summary: `Single keys mint on all ${n} tokens, directly or through an operator wallet; no cap in the token`,
      text: `ISSUER_ROLE on each of the ${n} tokens: ${[list(directIssuers), ...walletWords].filter(Boolean).join('; ')}.${walletLine} Each token's admin, ${list(tokenAdmin)}, can mint too and grant the role. The token's mint has no cap.` })
    : answerFrom({ possible: true, holders: [...issuers, ...tokenAdmin], limit: null, sources: [token], summary: `${keyWords(issuers)} hold ISSUER_ROLE on all ${n} tokens; ${tokenAdmin.length === 1 && tokenAdmin[0]!.kind === 'eoa' ? 'one key' : 'the admin'} can grant it`,
      text: `ISSUER_ROLE on each of the ${n} tokens: ${list(issuers)}. Each token's admin, ${list(tokenAdmin)}, can grant it.` });
  const multiplierKeys = [...directIssuers, ...opWallets.map((w) => w.owner), ...tokenAdmin];
  return {
    create: createAnswer,
    change: answerFrom({ possible: true, holders: [upgrader], limit: null, sources: [beacon], summary: `${upgrader.kind === 'eoa' ? 'One single key' : 'The beacon owner'} can replace the code of all ${n} tokens at once`,
      text: `One beacon holds the code of all ${n} tokens; its owner can replace it at once: ${list([upgrader])}.` }),
    // From the verified sources (SecuritiesToken._update, PauseManager, Compliance); without them, only the
    // addresses the tokens return and the roles read on them are stated (spec: signature-database names are leads).
    freeze: verified
      ? answerFrom({ possible: true, holders: [...pmOps, ...pmAdmin, ...listOps, ...listCompliance, ...listAdmin, ...tokenAdmin], limit: null, sources: [codeSrc(pauseManager, block), codeSrc(compliance, block), codeSrc(BSTOCKS_VERIFIED.token, block)],
        summary: 'Single keys pause tokens and block addresses; the token has no function that takes tokens',
        text: `Pause one token or all of them (PauseManager ${short(pauseManager)}): OPS_ROLE, ${list(pmOps)}, or its admin, ${list(pmAdmin)}. Block an address on one token, or on every token through a sanctions list (Compliance ${short(compliance)}): OPS_ROLE, ${list(listOps)}; COMPLIANCE_ROLE, ${list(listCompliance) || 'no holder'}; or its admin, ${list(listAdmin)}. A paused token, or a blocked or sanctioned sender or receiver, stops the transfer. Each token's admin, ${list(tokenAdmin)}, can point the token at another pause manager or compliance contract. The token has no function that takes tokens from an account; replacing its code could add one (see the contract answer).` })
      : answerFrom({ possible: null, holders: [...pmOps, ...listOps, ...pmAdmin, ...listAdmin], limit: null, sources: [pm, listSrc], summary: 'A pause manager and a compliance contract are read; what they can do is not read yet',
        text: `The tokens' pauseManager() is ${short(pauseManager)}, where OPS_ROLE is held by ${list(pmOps)} and its admin is ${list(pmAdmin)}; their compliance() is ${short(compliance)}, where OPS_ROLE is held by ${list(listOps)} and its admin is ${list(listAdmin)}. What these two contracts can do is not read yet.` }),
    // SecuritiesToken.setUIMultiplier: DEFAULT_ADMIN_ROLE or ISSUER_ROLE; 1e-9x to 1e9x, effective after now, at most 365 days ahead.
    multiplier: verified && unreadIssuers.length === 0
      ? answerFrom({ possible: true, holders: multiplierKeys, limit: null, sources: [token, codeSrc(BSTOCKS_VERIFIED.token, block)],
        summary: 'One key sets any value, taking effect a second later or up to a year ahead',
        text: `setUIMultiplier on each token: its admin, ${list(tokenAdmin)}; ISSUER_ROLE, ${list(directIssuers)}${opWallets.length ? `; and, through the operator wallet, its owner, ${list(opWallets.map((w) => w.owner))}` : ''}. Any value from 0.000000001x to 1,000,000,000x, taking effect from one second to 365 days later; a pending change can be replaced before it takes effect.` })
      : answerFrom({ possible: null, holders: [], limit: null, sources: [], summary: 'Who sets the multiplier is not read yet',
        text: 'Who sets the multiplier is not read yet.' }),
  };
}

// ---------------------------------------------------------------- Coinbase (B20 on Base)
// Every minted token on Coinbase's published list. Who holds each role: the tokens' and the supply
// manager's own role events since the first B20 token, replayed with the B20 monitor's checks; the
// manager's minting callers from its CallerConfigured / CallerRemoved. What each role can do: the B20
// specification for the tokens, the manager's verified source (TokenSupplyManager) for the manager.
const BASE_HYPERSYNC = 'https://8453.hypersync.xyz/query';
const specSrc = (page: string): AnswerSource => ({ url: `https://docs.base.org/specifications/b20/concepts/${page}.md`, read_on: TODAY, chain_id: null, contract: null, block: null });

async function coinbase(): Promise<Record<DesignQuestion, ControlAnswer>> {
  const tokens = (await fetchCoinbaseList(fetch)).filter(isMinted).map((t) => t.address.toLowerCase());
  if (tokens.length === 0) throw new Error('Coinbase: the published list has no minted token');
  const block = Number(await once('base block', () => client(8453).getBlockNumber()));
  const roleTopics = [TOPIC.RoleGranted, TOPIC.RoleRevoked, TOPIC.RoleAdminChanged];
  const filters = [
    { address: tokens, topics: [[...roleTopics, TOPIC.PolicyUpdated]] },
    { address: [SUPPLY_MANAGER], topics: [[...roleTopics, TOPIC.CallerConfigured, TOPIC.CallerRemoved]] },
    { address: [POLICY_REGISTRY], topics: [[TOPIC.PolicyAdminUpdated]] },
  ];
  const logs: DecodedLog[] = [];
  let next = B20_START_BLOCK;
  for (let page = 0; page < 200 && next <= block; page++) {
    if (page > 0) await sleep(HYPERSYNC_PACING_MS);
    const r = await fetchLogs({ url: BASE_HYPERSYNC, token: process.env.HYPERSYNC_TOKEN!, fromBlock: next, toBlock: block, filters, fetchFn: fetch });
    const d = decodeAll(r.logs);
    // A role log that does not decode would drop a grant or a revoke without a trace.
    if (d.undecoded.size) throw new Error(`Coinbase: ${[...d.undecoded.values()].reduce((a, b) => a + b, 0)} role logs did not decode`);
    logs.push(...d.decoded);
    next = r.nextBlock;
  }
  assertReachedHead('Coinbase role events', next, block);

  // The read assumes every listed token has the same holders; a token that differs stops the pass.
  const asText = (h: Record<string, string[]>) => JSON.stringify(Object.entries(h).filter(([, v]) => v.length > 0).sort(([a], [b]) => a.localeCompare(b)));
  const perToken = tokens.map((t) => rolesCheck(logs.filter((l) => l.address === t)));
  const shapes = new Set(perToken.map((r) => asText(r.holders)));
  if (shapes.size !== 1) throw new Error(`Coinbase: the ${tokens.length} tokens have ${shapes.size} different sets of role holders`);
  if (perToken.some((r) => r.changes.some((c) => c.event === 'RoleAdminChanged'))) throw new Error('Coinbase: a role admin was changed; "the admin grants every role" no longer holds');
  const roles = perToken[0]!.holders;
  const managerLogs = logs.filter((l) => l.address === SUPPLY_MANAGER);
  const manager = rolesCheck(managerLogs).holders;
  const mgr = (name: string) => manager[name] ?? manager[keccak256(toHex(name))] ?? [];
  const callerSets = new Set(tokens.map((t) => JSON.stringify(allowanceCheck(managerLogs, t).callers.filter((c) => !c.removed).map((c) => [c.caller, c.interval_s]).sort())));
  if (callerSets.size !== 1) throw new Error(`Coinbase: the ${tokens.length} tokens have ${callerSets.size} different sets of minting callers`);
  const callers = JSON.parse([...callerSets][0]!) as [string, number][];
  const intervals = new Set(callers.map(([, i]) => i));
  if (callers.length === 0 || intervals.size !== 1) throw new Error(`Coinbase: expected minting callers with one interval, found ${JSON.stringify(callers)}`);
  const hours = [...intervals][0]! / 3600;
  const [impl] = await storageAddresses(8453, [SUPPLY_MANAGER], EIP1967.implementation);
  if (!impl) throw new Error('Coinbase: the supply manager has no ERC-1967 implementation');

  const of = async (addrs: readonly string[] | undefined, role: string) => Promise.all((addrs ?? []).map((a) => holder(8453, a, role)));
  // The policies the tokens check: every listed token must bind the same policy to each scope, as for the roles.
  const n = tokens.length;
  const inUse = policiesInUse(
    logs.filter((l) => l.event === 'PolicyUpdated' && tokens.includes(l.address)).map((l) => ({ token: l.address, scope: String(l.args.policyScope).toLowerCase(), newPolicyId: String(l.args.newPolicyId), block: l.block, logIndex: l.logIndex }))
  );
  const policyOf = (scope: PolicyScope): string => {
    const byId = inUse.get(POLICY_SCOPE_IDS[scope]);
    if (!byId || byId.size !== 1 || [...byId.values()][0]!.length !== n) throw new Error(`Coinbase: the ${n} tokens do not all bind one policy to ${scope}`);
    return [...byId.keys()][0]!;
  };
  // The admin a policy's last PolicyAdminUpdated names must be the one the registry returns now.
  const policyAdmin = async (id: string): Promise<string> => {
    const logged = logs.filter((l) => l.address === POLICY_REGISTRY && l.event === 'PolicyAdminUpdated' && String(l.args.policyId) === id).sort((a, b) => a.block - b.block || a.logIndex - b.logIndex).at(-1);
    const now = String(await once(`policy ${id} admin`, () => client(8453).readContract({ address: POLICY_REGISTRY as Address, abi: ABI, functionName: 'policyAdmin', args: [BigInt(id)], blockNumber: BigInt(block) }))).toLowerCase();
    if (!logged || String(logged.args.newAdmin).toLowerCase() !== now) throw new Error(`Coinbase: policy ${id}'s admin is ${now} on chain, not the last PolicyAdminUpdated (${logged ? String(logged.args.newAdmin) : 'none'})`);
    return now;
  };
  const gate = TRANSFER_GATE_SCOPES.map(policyOf);
  if (new Set(gate).size !== 1) throw new Error(`Coinbase: transfers and mints check ${new Set(gate).size} different policies`);
  const blocklist = gate[0]!;
  const seizable = policyOf('SEIZE_EXEMPT_POLICY');
  const minters = roles.MINT_ROLE ?? [];
  if (!minters.includes(SUPPLY_MANAGER)) throw new Error('Coinbase: the supply manager does not hold MINT_ROLE');
  const admin = await of(roles.DEFAULT_ADMIN_ROLE, 'DEFAULT_ADMIN_ROLE');
  const otherMinters = await of(minters.filter((a) => a !== SUPPLY_MANAGER), 'MINT_ROLE');
  const callerKeys = await of(callers.map(([c]) => c), 'minting caller');
  const mgrAdmin = await of(mgr('DEFAULT_ADMIN_ROLE'), 'supply manager DEFAULT_ADMIN_ROLE');
  const mgrUpgrader = await of(mgr('UPGRADER_ROLE'), 'supply manager UPGRADER_ROLE');
  const pause = await of(roles.PAUSE_ROLE, 'PAUSE_ROLE'), unpause = await of(roles.UNPAUSE_ROLE, 'UNPAUSE_ROLE');
  const seize = await of(roles.SEIZE_ROLE, 'SEIZE_ROLE'), burnBlocked = await of(roles.BURN_BLOCKED_ROLE, 'BURN_BLOCKED_ROLE');
  const operator = await of(roles.OPERATOR_ROLE, 'OPERATOR_ROLE');
  if (admin.length === 0 || mgrAdmin.length === 0 || mgrUpgrader.length === 0 || operator.length === 0) throw new Error('Coinbase: a token admin, a manager admin, a manager upgrader and an operator were expected');
  const blockAdminAddress = await policyAdmin(blocklist);
  const seizeAdmin = await policyAdmin(seizable);
  if (!admin.some((h) => h.address === seizeAdmin)) throw new Error(`Coinbase: policy ${seizable} (SEIZE_EXEMPT_POLICY) is not kept by the token admin`);
  const ownBlocklist = admin.some((h) => h.address === blockAdminAddress);
  const blockAdmin = ownBlocklist ? [] : await of([blockAdminAddress], `policy ${blocklist} admin (blocklist)`);
  const blocklistLine = ownBlocklist
    ? ` The blocklist they check on transfers and mints (policy ${blocklist}) is kept by the same admin.`
    : ` Transfers and mints of all ${n} tokens check one blocklist (policy ${blocklist}), kept by ${list(blockAdmin)}, which can add any address at once.`;
  const sameAdmin = asText({ a: admin.map((h) => h.address).sort() }) === asText({ a: mgrAdmin.map((h) => h.address).sort() });
  console.log(`coinbase: ${n} tokens through block ${block}, ${logs.length} role, caller and policy logs; supply manager implementation ${impl}; ${Object.entries(roles).map(([r, h]) => `${r} ${h.length}`).join(', ')}; manager admin ${mgrAdmin.length}, upgrader ${mgrUpgrader.length}; callers ${callers.length} (${hours} h)`);

  const sm = src(8453, SUPPLY_MANAGER, block), smCode = src(8453, impl, block), token = src(8453, tokens[0]!, block);
  const managerWords = `Coinbase's token supply manager (${short(SUPPLY_MANAGER)})`;
  const adminWords = sameAdmin ? `The manager's admin, ${list(mgrAdmin)}, sets that allowance and is also each token's admin, who can grant any role` : `The manager's admin, ${list(mgrAdmin)}, sets that allowance; each token's admin, ${list(admin)}, can grant any role`;
  const otherMintLine = otherMinters.length ? ` MINT_ROLE is also held by ${list(otherMinters)}.` : '';
  // SEIZE_ROLE (seizeWithMemo) and BURN_BLOCKED_ROLE (the deprecated burnBlocked), per the specification's role table.
  const takers = [{ role: 'SEIZE_ROLE', what: 'takes tokens from an account', hs: seize }, { role: 'BURN_BLOCKED_ROLE', what: 'burns the tokens of a blocked account', hs: burnBlocked }];
  const takeLine = takers.every((t) => t.hs.length === 0)
    ? `SEIZE_ROLE, which takes tokens from an account, and BURN_BLOCKED_ROLE, which burns the tokens of a blocked account, are held by no account on any of the ${n} tokens now.`
    : takers.map((t) => `${t.role}, which ${t.what}: ${list(t.hs) || `no account on any of the ${n} tokens now`}.`).join(' ');
  return {
    create: answerFrom({ possible: true, holders: [...callerKeys, ...otherMinters, ...mgrAdmin, ...admin, ...mgrUpgrader], limit: { text: `a ${hours}-hour allowance per caller, set on the supply manager`, changers: [...mgrAdmin, ...mgrUpgrader] }, sources: [token, sm, smCode, specSrc('roles-and-pause')],
      summary: `One key mints through the supply manager, within a ${hours}-hour allowance one key sets`,
      text: `MINT_ROLE on each of the ${n} tokens: ${managerWords}, a contract. It mints when ${list(callerKeys)} asks, within an allowance per token refilled over ${hours} hours.${otherMintLine} ${adminWords}, MINT_ROLE included. The manager's code can be replaced at once by ${list(mgrUpgrader)}.` }),
    change: answerFrom({ possible: true, holders: [...mgrUpgrader, ...admin], limit: null, sources: [sm, smCode, { url: 'https://docs.base.org/base-chain/specs/upgrades/beryl/b20.md', read_on: TODAY, chain_id: null, contract: null, block: null }],
      summary: "The tokens change with Base upgrades; one key can replace the supply manager's code at once",
      text: `B20 tokens are Rust precompiles, not contracts with an upgrade key: their behaviour changes with Base network upgrades (the specification names Everest and Cobalt). How Base itself is upgraded is not read yet. ${managerWords}, which holds MINT_ROLE and BURN_ROLE on every token, is an upgradeable proxy whose code UPGRADER_ROLE can replace at once: ${list(mgrUpgrader)}. Each token's admin, ${list(admin)}, can grant any role.` }),
    freeze: answerFrom({ possible: true, holders: [...pause, ...seize, ...burnBlocked, ...admin, ...blockAdmin], limit: null, sources: [token, sm, src(8453, POLICY_REGISTRY, block), specSrc('roles-and-pause'), specSrc('policies')],
      summary: seize.length ? 'One key pauses; an account holds the seize role' : 'One key pauses; nobody holds the seize role now, and one admin key can grant it',
      text: `PAUSE_ROLE pauses transfers, mints, burns or seizures, each on its own: ${list(pause)}; UNPAUSE_ROLE: ${list(unpause) || 'no holder'}. ${takeLine} Each token's admin, ${list(admin)}, can grant both, and sets the token's policies, which can block addresses and decide which accounts can be seized.${blocklistLine} Each seizure pegproof reads is listed under this answer.` }),
    multiplier: answerFrom({ possible: true, holders: operator, limit: null, sources: [token, specSrc('multipliers'), specSrc('roles-and-pause')],
      summary: 'One key announces and schedules each change, and can apply one at once',
      text: `OPERATOR_ROLE announces and schedules each change, and can also apply a value at once with the older updateMultiplier: ${list(operator)}. pegproof checks that every change sits inside Coinbase's on-chain announcement.` }),
  };
}

// ---------------------------------------------------------------- dated record of use (--use)
// Ondo's and xStocks' uses on the chains already read, written as dated lines (spec 2026-11-18, "Other
// issuers (dated)"). HyperSync only, 3 s between pages; a scan stopped before the head gives no line.
const UPGRADED = '0xbc7cd75a20ee27fd9adebab32041f755214dbc6bffa90cc0225b39da2e5c2d3b';
/** Before either issuer deployed on the chain: every proxy's deployment event is inside the read. */
const USE_FROM: Record<number, number> = { 1: 22_000_000, 56: 50_000_000 };
const USE_PAGES = 250;
const HYPERSYNC: Record<number, string> = { 1: 'https://1.hypersync.xyz/query', 56: 'https://56.hypersync.xyz/query' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function scanToHead(chain: number, filters: { address: string[]; topics: string[][] }[]): Promise<{ logs: Awaited<ReturnType<typeof fetchLogs>>['logs']; through: number; complete: boolean }> {
  const logs: Awaited<ReturnType<typeof fetchLogs>>['logs'] = [];
  let from = USE_FROM[chain]!;
  for (let page = 0; page < USE_PAGES; page++) {
    const r = await fetchLogs({ url: HYPERSYNC[chain]!, token: process.env.HYPERSYNC_TOKEN!, fromBlock: from, toBlock: 4_000_000_000, filters, fetchFn: fetch });
    logs.push(...r.logs);
    if (r.nextBlock >= r.archiveHeight) return { logs, through: r.archiveHeight - 1, complete: true };
    from = r.nextBlock;
    if (page % 20 === 19) console.log(`--use ${CHAIN[chain]}: page ${page + 1}, block ${from} of ${r.archiveHeight}`);
    await sleep(HYPERSYNC_PACING_MS);
  }
  return { logs, through: from - 1, complete: false };
}

const onChain = (chain: number, sentence: string) => `On ${CHAIN[chain]}, ${sentence[0]!.toLowerCase()}${sentence.slice(1)}`;

async function useRecord(file: string): Promise<void> {
  const saved = JSON.parse(readFileSync(file, 'utf8')) as Saved[];
  const answersOf = (id: string) => saved.find(([k]) => k === id)?.[1];
  const ondoA = answersOf('ondo'), xsA = answersOf('xstocks');
  if (!ondoA || !xsA) throw new Error('--use needs the saved Ondo and xStocks answers');
  for (const a of [...Object.values(ondoA), ...Object.values(xsA)]) delete a.uses;
  for (const chain of [1, 56]) {
    const xs = [...new Set(listedTokens().filter((t) => t.issuer === 'xstocks' && t.chain_ids.includes(chain)).map((t) => t.address.toLowerCase()))];
    const ondoTokens = [...new Set(listedTokens().filter((t) => t.issuer === 'ondo' && t.chain_ids.includes(chain)).map((t) => t.address.toLowerCase()))];
    const beacons = [...new Set((await storageAddresses(chain, ondoTokens, EIP1967.beacon)).filter((b): b is Hex => b !== null).map((b) => b.toLowerCase()))];
    const gm = GM_TOKEN_MANAGER[chain]!.toLowerCase();
    const r = await scanToHead(chain, [
      { address: xs, topics: [[UPGRADED]] },
      { address: beacons, topics: [[UPGRADED]] },
      { address: [gm], topics: [[RG, RR]] },
    ]);
    if (!r.complete) {
      console.log(`--use ${CHAIN[chain]}: stopped at block ${r.through} before the head, no line written`);
      continue;
    }
    const upgrades = (set: Set<string>) =>
      r.logs.filter((l) => set.has(l.address) && l.topics[0] === UPGRADED).map((l) => ({ contract: l.address, implementation: `0x${l.topics[1]!.slice(26)}`, block: l.block, logIndex: l.logIndex, time: new Date(l.blockTime * 1000).toISOString() }));
    const xsUp = upgrades(new Set(xs)), ondoUp = upgrades(new Set(beacons));
    const xr = codeReplacements(xsUp), or = codeReplacements(ondoUp);
    const seen = new Set(xsUp.map((u) => u.contract));
    const roles = r.logs.filter((l) => l.address === gm && (l.topics[0] === RG || l.topics[0] === RR)).sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);
    const at = (l: (typeof roles)[number] | undefined) => (l ? new Date(l.blockTime * 1000).toISOString() : null);
    console.log(`--use ${CHAIN[chain]}: through ${r.through}; xStocks ${xsUp.length} Upgraded on ${seen.size} of ${xs.length} tokens, ${xr.replacements} replacements on ${xr.contracts}; Ondo beacons ${beacons.length}, ${ondoUp.length} Upgraded, ${or.replacements} replacements; token manager ${roles.length} role events`);
    const use = (text: string) => ({ text: onChain(chain, text), read_on: TODAY, block: r.through });
    // A listed address with no Upgraded event at all was not deployed as a proxy inside the read: its line would overclaim.
    if (seen.size === xs.length) (xsA.change.uses ??= []).push(use(usedSince('Code replaced', xr.replacements, xr.since, xr.last, xr.contracts > 1 ? `on ${xr.contracts.toLocaleString('en-US')} tokens` : null)));
    else console.log(`--use ${CHAIN[chain]}: ${xs.length - seen.size} xStocks tokens show no Upgraded event; no xStocks line`);
    if (beacons.length && new Set(ondoUp.map((u) => u.contract)).size === beacons.length) (ondoA.change.uses ??= []).push(use(usedSince("The tokens' code replaced", or.replacements, or.since, or.last, or.contracts > 1 ? `on ${or.contracts} beacons` : null)));
    if (roles.length) (ondoA.create.uses ??= []).push(use(usedSince('Roles on the token manager changed', roles.length, at(roles[0]), at(roles[roles.length - 1]), null)));
  }
  writeFileSync(file, JSON.stringify(saved, null, 2) + '\n');
}

// ---------------------------------------------------------------- write
// --save <file>: keep the answers; --write <file>: write the curated files from saved answers, no network.
const out = (rel: string) => fileURLToPath(new URL(rel, import.meta.url).href);
const arg = (flag: string) => (process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : undefined);
const fromFile = arg('--write');
// --only robinhood,xstocks: read just those and merge them into the --save file's other issuers.
const READERS = { robinhood, ondo, xstocks, bstocks, coinbase } as const;
const only = (arg('--only') ?? 'robinhood,ondo,xstocks,bstocks,coinbase').split(',') as (keyof typeof READERS)[];
type Saved = [string, Record<DesignQuestion, ControlAnswer>, FoundOnChain?];
if (arg('--use')) {
  await useRecord(arg('--use')!);
  console.log(`\nreads: ${calls} calls; uses saved into ${arg('--use')} (write with --write)`);
  process.exit(0);
}
let results: Saved[];
if (fromFile) results = JSON.parse(readFileSync(fromFile, 'utf8'));
else {
  const kept = arg('--save') && arg('--only') ? (JSON.parse(readFileSync(arg('--save')!, 'utf8')) as Saved[]) : [];
  const fresh = new Map<string, Record<DesignQuestion, ControlAnswer>>();
  for (const id of only) fresh.set(id, await READERS[id]());
  // A fresh read carries no dated record of use (--use writes those): the saved lines stay until --use runs again.
  for (const [id, answers] of fresh) {
    const old = kept.find(([k]) => k === id)?.[1];
    if (old) for (const q of Object.keys(answers) as DesignQuestion[]) if (old[q]?.uses && !answers[q].uses) answers[q].uses = old[q].uses;
  }
  results = (['robinhood', 'ondo', 'xstocks', 'bstocks', 'coinbase'] as const).flatMap((id): Saved[] =>
    fresh.has(id) ? [extras.has(id) ? [id, fresh.get(id)!, extras.get(id)!] : [id, fresh.get(id)!]] : kept.filter(([k]) => k === id)
  );
}
if (arg('--save')) writeFileSync(arg('--save')!, JSON.stringify(results, null, 2) + '\n');
for (const [id, answers, found] of results) {
  console.log(`\n== ${id}`);
  for (const [q, a] of Object.entries(answers)) console.log(`  ${q}: [${a.holders.map((h) => `${h.role}:${h.kind}${h.threshold ? h.threshold : ''}`).join(' ')}] ${a.text}`);
  if (!DRY && fromFile) {
    const path = out(`../curated/issuer-facts/${id}.json`);
    const facts = JSON.parse(readFileSync(path, 'utf8'));
    facts.answers = answers;
    // Contracts found on chain (bStocks): the facts say how and when; the list keeps every address.
    if (found) {
      facts.found_on_chain = found.found;
      writeFileSync(out(`../curated/issuer-lists/${id}-onchain.json`), JSON.stringify(found.list, null, 2) + '\n');
    }
    writeFileSync(path, JSON.stringify(facts, null, 2) + '\n');
  }
}
console.log(`\nreads: ${calls} calls${fromFile ? ' (from the saved answers, none now)' : ''}${!fromFile ? '; nothing written (write with --write <saved file>)' : ''}`);
export type { ControlEvidence };
