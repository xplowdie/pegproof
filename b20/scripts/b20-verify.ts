/**
 * Rebuilds the B20 checks from public data alone: Coinbase's list, logs from HyperSync since the first
 * B20 token, and state read at one Base block. No database, no Cloudflare APIs: the same filters,
 * subjects, decoding and checks as the Worker. Prints the gate summary (Markdown) on stdout and its
 * progress on stderr.
 *
 *   HYPERSYNC_TOKEN=... npx tsx scripts/b20-verify.ts [--aave-only] [--at <block>]
 *
 * BASE_RPC and HYPERSYNC_URL may override the public defaults.
 */
import { pad } from 'viem';
import { AAVE_SYMBOLS, B20_START_BLOCK, POLICY_REGISTRY, SUPPLY_MANAGER, FACTORY } from '../src/config.js';
import { TOPIC } from '../src/core/abi.js';
import { computeChecks } from '../src/core/all-checks.js';
import { decodeAll } from '../src/core/decode.js';
import { filtersFor, subjectOf, tokenFilters, type LogFilter } from '../src/core/filters.js';
import { renderSummary, type SummaryRow } from '../src/core/summary.js';
import type { DecodedLog } from '../src/core/types.js';
import { fetchCoinbaseList, isMinted } from '../src/coinbase.js';
import { fetchLogs, HYPERSYNC_PACING_MS } from '../src/hypersync.js';
import { blockAt, readState } from '../src/rpc.js';
import { realSleep } from '../src/sleep.js';

const RPC = process.env.BASE_RPC ?? 'https://mainnet.base.org';
const HS = process.env.HYPERSYNC_URL ?? 'https://8453.hypersync.xyz/query';
const TOKEN = process.env.HYPERSYNC_TOKEN ?? '';
const args = process.argv.slice(2);
const aaveOnly = args.includes('--aave-only');
const atArg = args.includes('--at') ? Number(args[args.indexOf('--at') + 1]) : null;
const MAX_PAGES = 400;
const log = (m: string) => process.stderr.write(m + '\n');

let rpcCalls = 0;
const fetchFn = (async (url: RequestInfo | URL, init?: RequestInit) => {
  if (String(url) === RPC) rpcCalls++;
  return fetch(url, init);
}) as typeof fetch;

if (!TOKEN) {
  log('HYPERSYNC_TOKEN is not set');
  process.exit(2);
}

const aave = new Set<string>(AAVE_SYMBOLS);
const listed = (await fetchCoinbaseList(fetchFn)).filter(isMinted);
const tracked = aaveOnly ? listed.filter((t) => aave.has(t.symbol)) : listed;
const addresses = tracked.map((t) => t.address);
log(`tokens: ${tracked.length}${aaveOnly ? ' (Aave only)' : ''}`);

const at = await blockAt(RPC, atArg ?? 'finalized', fetchFn);
log(`block: ${at.number}`);

// With a few tokens, only the supply manager's events that name them (token is the first or second
// indexed argument) plus its global acts; with all tokens, the Worker's own filters.
const padded = addresses.map((a) => pad(a as `0x${string}`).toLowerCase());
const filters: LogFilter[] = aaveOnly
  ? [
      ...tokenFilters(addresses),
      { address: [SUPPLY_MANAGER], topics: [null, padded] },
      { address: [SUPPLY_MANAGER], topics: [null, null, padded] },
      { address: [SUPPLY_MANAGER], topics: [[TOPIC.Upgraded, TOPIC.RedeemPolicyIdUpdated, TOPIC.RoleGranted, TOPIC.RoleRevoked, TOPIC.RoleAdminChanged]] },
      { address: [FACTORY], topics: [[TOPIC.B20Created], padded] },
      { address: [POLICY_REGISTRY], topics: [] },
    ]
  : filtersFor(addresses);

const decoded: DecodedLog[] = [];
const undecoded = new Map<string, number>();
let from = B20_START_BLOCK;
let pages = 0;
while (from <= at.number && pages < MAX_PAGES) {
  if (pages > 0) await realSleep(HYPERSYNC_PACING_MS);
  const res = await fetchLogs({ url: HS, token: TOKEN, fromBlock: from, toBlock: at.number, filters, fetchFn });
  pages++;
  const page = decodeAll(res.logs);
  decoded.push(...page.decoded);
  page.undecoded.forEach((n, a) => undecoded.set(a, (undecoded.get(a) ?? 0) + n));
  const covered = Math.min(res.nextBlock - 1, at.number);
  if (covered < from) break;
  from = covered + 1;
  if (pages % 10 === 0) log(`hypersync pages: ${pages}, up to block ${covered}, logs ${decoded.length}`);
}
if (from <= at.number) {
  log(`stopped at block ${from - 1} after ${pages} pages: the history is incomplete`);
  process.exit(1);
}
log(`hypersync pages: ${pages}, logs: ${decoded.length}`);
// Logs that matched the filters but no known event: no check uses them, so their count is reported.
log(`undecoded logs: ${undecoded.size ? JSON.stringify(Object.fromEntries(undecoded)) : 'none'}`);

// Grouped by subject exactly as the Worker stores them.
const bySubject = new Map<string, DecodedLog[]>();
for (const d of decoded) {
  const s = subjectOf(d);
  if (!bySubject.has(s)) bySubject.set(s, []);
  bySubject.get(s)!.push(d);
}
const policyLogs = decoded.filter((l) => l.address === POLICY_REGISTRY);
const state = await readState(RPC, addresses, at.number, fetchFn);

const rows: SummaryRow[] = [];
for (const t of tracked) {
  const s = state.get(t.address);
  if (!s || s instanceof Error) {
    log(`no state for ${t.symbol}: ${s instanceof Error ? s.message : 'missing'}`);
    continue;
  }
  const mine = bySubject.get(t.address) ?? [];
  rows.push({
    symbol: t.symbol,
    address: t.address,
    aave: aave.has(t.symbol),
    decimals: t.decimals,
    checks: computeChecks({
      token: t.address,
      tokenLogs: mine.filter((l) => l.address === t.address),
      managerLogs: mine.filter((l) => l.address === SUPPLY_MANAGER),
      globalManagerLogs: bySubject.get('manager') ?? [],
      policyLogs,
      state: s,
      atBlock: at.number,
      atTime: at.timestamp,
    }),
  });
}

process.stdout.write(renderSummary(rows, at.number, new Date(at.timestamp * 1000).toISOString()));
log(`rpc calls: ${rpcCalls}`);
