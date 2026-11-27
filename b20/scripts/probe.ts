/**
 * Read-only probe for the B20 monitor's open facts: Coinbase's list, HyperSync over the factory, the
 * 8 Aave tokens and the supply manager, the policy registry's log volume, and pinned state reads
 * through a JSON-RPC batch and through Multicall3. Every call is bounded; the HyperSync token comes
 * from the environment and is never printed.
 *
 *   HYPERSYNC_TOKEN=$(tr -d '\n' < ~/.config/pegproof/hypersync-token) npx tsx scripts/probe.ts
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeFunctionResult, encodeFunctionData, parseAbi, parseAbiItem, toEventSelector, type AbiEvent } from 'viem';

const HERE = dirname(fileURLToPath(import.meta.url));
const TOKEN = process.env.HYPERSYNC_TOKEN ?? '';
const HYPERSYNC_URLS = ['https://8453.hypersync.xyz/query', 'https://base.hypersync.xyz/query'];
const RPC_URLS = ['https://mainnet.base.org', 'https://base-rpc.publicnode.com'];
/** The B20 factory precompile (base-std StdPrecompiles), which emits B20Created; Coinbase's own factory sits in front of it. */
const FACTORY = '0xb20f000000000000000000000000000000000000';
const SUPPLY_MANAGER = '0xd1ca4dacdf3231011d175351f1f02d15c7c5664c';
const POLICY_REGISTRY = '0x8453000000000000000000000000000000000002';
const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
const AAVE_SYMBOLS = ['AAPLc', 'AMZNc', 'GOOGLc', 'METAc', 'MSFTc', 'NVDAc', 'TSLAc', 'SPCXc'];
const ZERO_TOPIC = '0x' + '0'.repeat(64);
const MAX_PAGES = 30;
/** A block before the first B20 token: scanning Base from genesis on the free tier hits its rate limit. */
const START_SEARCH_BLOCK = 49_500_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const TOKEN_EVENTS = [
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
];
const MANAGER_EVENTS = [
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
];
const FACTORY_EVENT = 'event B20Created(address indexed token, uint8 indexed variant, string name, string symbol, uint8 decimals, bytes variantEventParams)';

const selectorOf = (sig: string) => toEventSelector(parseAbiItem(sig) as AbiEvent);
const NAME_BY_TOPIC = new Map<string, string>(
  [...TOKEN_EVENTS, ...MANAGER_EVENTS, FACTORY_EVENT].map((s) => [selectorOf(s), (parseAbiItem(s) as AbiEvent).name])
);

let rpcCalls = 0;
let hypersyncCalls = 0;
const findings: Record<string, unknown> = {};
const say = (k: string, v: unknown) => {
  findings[k] = v;
  console.log(`${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
};

interface HsResponse { data: { logs?: any[]; transactions?: any[]; blocks?: any[] }[]; next_block: number; archive_height: number }

let hypersyncUrl: string | null = null;
async function hypersync(body: Record<string, unknown>): Promise<HsResponse> {
  const urls = hypersyncUrl ? [hypersyncUrl] : HYPERSYNC_URLS;
  let last = '';
  for (const url of urls) {
    let res: Response;
    for (let attempt = 0; ; attempt++) {
      await sleep(3000);
      hypersyncCalls++;
      res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body) });
      if (res.status !== 429 || attempt === 2) break;
      await sleep(30_000);
    }
    if (res.ok) {
      hypersyncUrl = url;
      return (await res.json()) as HsResponse;
    }
    last = `${url} -> HTTP ${res.status}`;
  }
  throw new Error(`HyperSync refused: ${last}`);
}

const FIELDS = {
  block: ['number', 'timestamp'],
  transaction: ['block_number', 'hash', 'from', 'to'],
  log: ['block_number', 'transaction_hash', 'log_index', 'address', 'data', 'topic0', 'topic1', 'topic2', 'topic3'],
};

async function rpc(body: unknown): Promise<any> {
  let last = '';
  for (const url of RPC_URLS) {
    rpcCalls++;
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const text = await res.text();
    if (res.ok && !/cf-chl|challenge-platform/i.test(text)) {
      findings.rpc_url = url;
      return JSON.parse(text);
    }
    last = `${url} -> HTTP ${res.status}`;
  }
  throw new Error(`RPC refused: ${last}`);
}

async function step(name: string, fn: () => Promise<void>) {
  try {
    await fn();
  } catch (e) {
    say(`${name}_error`, e instanceof Error ? e.message.replaceAll(TOKEN || '\u0000', '[token]') : String(e));
  }
}

const aave: Record<string, string> = {};

await step('list', async () => {
  const rows: any[] = [];
  let pageToken: string | undefined;
  for (let p = 0; p < 5; p++) {
    const url = new URL('https://api.coinbase.com/v1/tokenized-stocks');
    url.searchParams.set('page_size', '500');
    if (pageToken) url.searchParams.set('page_token', pageToken);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`list HTTP ${res.status}`);
    const body = (await res.json()) as any;
    const page = body.tokens ?? [];
    if (p === 0) say('list_response_keys', Object.keys(body));
    rows.push(...page);
    pageToken = body.next_page_token || undefined;
    if (!pageToken) break;
  }
  // total_supply is a decimal string in whole tokens ("106.0015844"), not raw units.
  const minted = rows.filter((r) => Number(r.total_supply || 0) > 0 || r.first_mint_date);
  for (const s of AAVE_SYMBOLS) {
    const r = rows.find((x) => x.symbol === s);
    if (r) aave[s] = String(r.contract_address).toLowerCase();
  }
  say('list_tokens', rows.length);
  say('list_minted', minted.length);
  say('aave_addresses', aave);
  say('list_row_keys', rows[0] ? Object.keys(rows[0]) : []);
});

let startBlock = 0;
await step('start_block', async () => {
  let from = START_SEARCH_BLOCK;
  for (let p = 0; p < MAX_PAGES; p++) {
    const r = await hypersync({ from_block: from, logs: [{ address: [FACTORY], topics: [[selectorOf(FACTORY_EVENT)]] }], field_selection: { log: ['block_number'] }, max_num_logs: 1 });
    const logs = r.data.flatMap((c) => c.logs ?? []);
    if (logs.length) {
      startBlock = Math.min(...logs.map((l) => Number(l.block_number)));
      break;
    }
    if (r.next_block > r.archive_height) break;
    from = r.next_block;
  }
  say('hypersync_url', hypersyncUrl);
  say('start_block', startBlock);
});

await step('logs', async () => {
  const addrs = Object.values(aave);
  const nonTransfer = TOKEN_EVENTS.slice(1).map(selectorOf);
  const transfer = selectorOf(TOKEN_EVENTS[0]!);
  const selections = [
    { address: addrs, topics: [[transfer], [ZERO_TOPIC]] },
    { address: addrs, topics: [[transfer], [], [ZERO_TOPIC]] },
    { address: addrs, topics: [nonTransfer] },
    { address: [SUPPLY_MANAGER] },
  ];
  const counts: Record<string, Record<string, number>> = {};
  const logs: any[] = [];
  const txs = new Map<string, any>();
  const blocks = new Map<number, any>();
  let from = startBlock;
  let pages = 0;
  let complete = false;
  for (; pages < MAX_PAGES; pages++) {
    const r = await hypersync({ from_block: from, logs: selections, field_selection: FIELDS, join_mode: 'Default' });
    for (const c of r.data) {
      for (const l of c.logs ?? []) logs.push(l);
      for (const t of c.transactions ?? []) txs.set(t.hash, t);
      for (const b of c.blocks ?? []) blocks.set(Number(b.number), b);
    }
    if (r.next_block > r.archive_height) { complete = true; break; }
    from = r.next_block;
  }
  for (const l of logs) {
    const name = NAME_BY_TOPIC.get(l.topic0) ?? `unknown:${String(l.topic0).slice(0, 10)}`;
    const a = String(l.address).toLowerCase();
    const key = a === SUPPLY_MANAGER ? 'supply_manager' : Object.entries(aave).find(([, v]) => v === a)?.[0] ?? a;
    ((counts[key] ??= {})[name] = (counts[key]![name] ?? 0) + 1);
  }
  say('logs_pages', pages + 1);
  say('logs_complete', complete);
  say('logs_total', logs.length);
  say('event_counts', counts);
  say('tx_fields_present', logs.length ? Boolean(txs.get(logs[0].transaction_hash)?.from) : null);
  say('block_timestamp_present', logs.length ? Boolean(blocks.get(Number(logs[0].block_number))?.timestamp) : null);

  // Configured intervals and the caller rule, decoded from the supply manager's non-indexed data.
  const mgrAbi = parseAbi(MANAGER_EVENTS);
  const { decodeEventLog } = await import('viem');
  const decode = (l: any) => {
    try {
      return decodeEventLog({ abi: mgrAbi, data: l.data, topics: [l.topic0, l.topic1, l.topic2, l.topic3].filter(Boolean) as any });
    } catch {
      return null;
    }
  };
  const configured = logs.filter((l) => NAME_BY_TOPIC.get(l.topic0) === 'CallerConfigured').map(decode).filter(Boolean) as any[];
  say('caller_configured', configured.map((d) => ({ token: d.args.token, caller: d.args.caller, amount: String(d.args.amount), interval: String(d.args.interval) })));

  const created = logs.filter((l) => NAME_BY_TOPIC.get(l.topic0) === 'Created');
  const mintTransfers = logs.filter((l) => l.topic0 === transfer && l.topic1 === ZERO_TOPIC);
  const createdTx = new Set(created.map((l) => l.transaction_hash));
  say('mints', mintTransfers.length);
  say('created', created.length);
  say('mints_without_created_in_same_tx', mintTransfers.filter((l) => !createdTx.has(l.transaction_hash)).length);
  const callerTo = created.map((l) => txs.get(l.transaction_hash)?.to?.toLowerCase());
  say('created_tx_to_is_supply_manager', `${callerTo.filter((t) => t === SUPPLY_MANAGER).length}/${created.length}`);

  // Fixture: up to 30 logs, distinct event names first, with their blocks and transactions.
  const seen = new Set<string>();
  const pick: any[] = [];
  for (const l of logs) if (!seen.has(l.topic0) && pick.length < 30) { seen.add(l.topic0); pick.push(l); }
  for (const l of logs) if (pick.length < 30 && !pick.includes(l)) pick.push(l);
  const fixture = {
    data: [{
      logs: pick,
      transactions: [...new Set(pick.map((l) => l.transaction_hash))].map((h) => txs.get(h)).filter(Boolean),
      blocks: [...new Set(pick.map((l) => Number(l.block_number)))].map((n) => blocks.get(n)).filter(Boolean),
    }],
    next_block: 0,
    archive_height: 0,
  };
  const out = join(HERE, '..', 'test', 'fixtures', 'hypersync-sample.json');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(fixture, null, 1) + '\n');
  say('fixture_logs', pick.length);
});

await step('policy_volume', async () => {
  let from = startBlock;
  let n = 0;
  let pages = 0;
  let complete = false;
  for (; pages < 10; pages++) {
    const r = await hypersync({ from_block: from, logs: [{ address: [POLICY_REGISTRY] }], field_selection: { log: ['block_number'] } });
    n += r.data.reduce((s, c) => s + (c.logs?.length ?? 0), 0);
    if (r.next_block > r.archive_height) { complete = true; break; }
    from = r.next_block;
  }
  say('policy_registry_logs', complete ? n : `>= ${n} (stopped after ${pages} pages)`);
});

await step('state', async () => {
  const fin = await rpc({ jsonrpc: '2.0', id: 1, method: 'eth_getBlockByNumber', params: ['finalized', false] });
  const block = fin.result.number as string;
  say('finalized_block', Number(block));
  const fnAbi = parseAbi([
    'function totalSupply() view returns (uint256)',
    'function uiMultiplier() view returns (uint256)',
    'function newUIMultiplier() view returns (uint256)',
    'function effectiveAt() view returns (uint256)',
  ]);
  const fns = ['totalSupply', 'uiMultiplier', 'newUIMultiplier', 'effectiveAt'] as const;
  const entries = Object.entries(aave);
  const batch = entries.flatMap(([, addr], i) => fns.map((fn, j) => ({ jsonrpc: '2.0', id: i * 10 + j, method: 'eth_call', params: [{ to: addr, data: encodeFunctionData({ abi: fnAbi, functionName: fn }) }, block] })));
  const res = (await rpc(batch)) as any[];
  const ok = Array.isArray(res) ? res.filter((r) => r.result && r.result !== '0x').length : 0;
  say('batch_state_ok', `${ok}/${batch.length}`);
  const decoded: Record<string, Record<string, string>> = {};
  if (Array.isArray(res)) {
    for (const r of res) {
      const [sym] = entries[Math.floor(r.id / 10)]!;
      const fn = fns[r.id % 10]!;
      if (r.result && r.result !== '0x') (decoded[sym] ??= {})[fn] = String(decodeFunctionResult({ abi: fnAbi, functionName: fn, data: r.result }));
      else (decoded[sym] ??= {})[fn] = `error: ${JSON.stringify(r.error ?? r.result).slice(0, 80)}`;
    }
  }
  say('state', decoded);

  const mcAbi = parseAbi(['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[])']);
  const calls = entries.flatMap(([, addr]) => fns.map((fn) => ({ target: addr as `0x${string}`, allowFailure: true, callData: encodeFunctionData({ abi: fnAbi, functionName: fn }) })));
  const mc = await rpc({ jsonrpc: '2.0', id: 99, method: 'eth_call', params: [{ to: MULTICALL3, data: encodeFunctionData({ abi: mcAbi, functionName: 'aggregate3', args: [calls] }) }, block] });
  if (mc.result) {
    const out = decodeFunctionResult({ abi: mcAbi, functionName: 'aggregate3', data: mc.result }) as readonly { success: boolean }[];
    say('multicall_state_ok', `${out.filter((o) => o.success).length}/${calls.length}`);
  } else {
    say('multicall_state_ok', `error: ${JSON.stringify(mc.error).slice(0, 120)}`);
  }
});

say('calls', { hypersync: hypersyncCalls, rpc: rpcCalls });
console.log('FINDINGS_JSON ' + JSON.stringify(findings));
