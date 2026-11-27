// `npm run parity:watch`: the price ratio between another issuer's token and Robinhood's token for
// the same stock, in the Uniswap v4 pools that trade one against the other on Robinhood Chain.
//
// Why: Robinhood reinvests dividends by raising each token's on-chain uiMultiplier (ERC-8056), so a
// Robinhood token is worth `multiplier` shares. Ondo's tokens carry no multiplier on-chain (a plain
// ERC-20; Ondo reinvests dividends net of withholding, off-chain). Each run records, per pair:
//   - ratio: the pool's price of one issuer token in Robinhood tokens, from StateView.getSlot0,
//   - Robinhood's multiplier as the chain reads it and as Robinhood's list publishes it, with any
//     pending change (the list shows a dividend before it reaches the chain),
//   - implied_issuer_multiplier = ratio x Robinhood multiplier: the shares per issuer token the pool
//     prices in. When Robinhood's multiplier steps at a dividend, this shows whether the pool follows.
// It appends to .superpowers/parity/parity.csv (git-ignored) and writes latest.md. Read-only: one
// request to Robinhood's list and one batched RPC call per run.
//
// The pools come from .superpowers/parity/pools.json, written by `--discover FROM_BLOCK`: a scan of
// the PoolManager's Initialize events from that block for pools between an issuer token and the
// Robinhood token of the same stock (100,000-block windows, the RPC's limit, one call every 250 ms).
// A rerun merges into the file. Pool creation is permissionless, so a pair can have several pools:
// each run reads them all and uses the one with the most liquidity.
//
// Usage: npm run parity:watch [-- --out DIR] [--discover FROM_BLOCK]

import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { keccak256, toBytes } from 'viem';
import { RH_RPC } from '../registry/src/chains.js';
import { loadOtherIssuers } from '../registry/src/other-issuers.js';
import { ROBINHOOD_ASSETS_URL, parseRobinhoodAssets, type RobinhoodAsset } from '../registry/src/robinhood-assets.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const USER_AGENT = 'pegproof-parity-watch/1 (issuer-pair parity, a few requests per run)';
// Uniswap's v4 deployments for Robinhood Chain (4663), developers.uniswap.org/docs/protocols/v4/deployments.
const POOL_MANAGER = '0x8366a39cc670b4001a1121b8f6a443a643e40951';
const STATE_VIEW = '0xf3334192d15450cdd385c8b70e03f9a6bd9e673b';
const MULTIPLIER_SELECTOR = '0xa60bf13d'; // uiMultiplier(), as collector/src/env.ts
const selector = (sig: string) => keccak256(toBytes(sig)).slice(0, 10);
const GET_SLOT0 = selector('getSlot0(bytes32)');
const GET_LIQUIDITY = selector('getLiquidity(bytes32)');
export const INITIALIZE_TOPIC = keccak256(toBytes('Initialize(bytes32,address,address,uint24,int24,address,uint160,int24)'));
const LOG_WINDOW = 100_000;
const LOG_PACE_MS = 250;
const RETRY_PAUSE_MS = 30_000;

export interface IssuerToken { issuer: string; ticker: string; underlying: string; address: string }
export interface RegistryToken { ticker: string; address: string }
export interface Pair { issuer: string; issuerTicker: string; rhTicker: string; issuerAddress: string; rhAddress: string }
export interface PoolRecord { pair: string; pool: string; currency0: string; currency1: string; fee: number; tickSpacing: number; hooks: string; block: number }

/** Every other-issuer token whose underlying has a Robinhood registry token, ordered by ticker. */
export function issuerPairs(tokens: readonly IssuerToken[], registry: readonly RegistryToken[]): Pair[] {
  const rh = new Map(registry.map((r) => [r.ticker, r.address.toLowerCase()]));
  return tokens
    .filter((t) => rh.has(t.underlying))
    .map((t) => ({ issuer: t.issuer, issuerTicker: t.ticker, rhTicker: t.underlying, issuerAddress: t.address.toLowerCase(), rhAddress: rh.get(t.underlying)! }))
    .sort((a, b) => a.issuerTicker.localeCompare(b.issuerTicker));
}

const pairName = (p: Pair) => `${p.issuerTicker}/${p.rhTicker}`;
const word = (data: string, i: number) => data.slice(2 + 64 * i, 2 + 64 * (i + 1));
const topicAddress = (t: string) => `0x${t.slice(-40)}`.toLowerCase();

/** The pool an Initialize log opens, when its two currencies are one of `pairs`; null otherwise. */
export function poolFromInitialize(log: { topics: string[]; data: string; blockNumber: string }, pairs: readonly Pair[]): PoolRecord | null {
  if (log.topics[0]?.toLowerCase() !== INITIALIZE_TOPIC) return null;
  const currency0 = topicAddress(log.topics[2]!);
  const currency1 = topicAddress(log.topics[3]!);
  const pair = pairs.find((p) => (p.issuerAddress === currency0 && p.rhAddress === currency1) || (p.issuerAddress === currency1 && p.rhAddress === currency0));
  if (!pair) return null;
  const ts = BigInt.asIntN(24, BigInt(`0x${word(log.data, 1)}`));
  return {
    pair: pairName(pair), pool: log.topics[1]!.toLowerCase(), currency0, currency1,
    fee: Number(BigInt(`0x${word(log.data, 0)}`)), tickSpacing: Number(ts),
    hooks: `0x${word(log.data, 2).slice(24)}`.toLowerCase(), block: Number(BigInt(log.blockNumber)),
  };
}

/** Price of one issuer token in Robinhood tokens from a pool's sqrtPriceX96 (both 18 decimals):
 * the pool price is currency1 per currency0, so it is inverted when the issuer token is currency1. */
export function poolRatio(sqrtPriceX96: bigint, issuerIsCurrency0: boolean): number {
  const price = (Number(sqrtPriceX96) / 2 ** 96) ** 2;
  return issuerIsCurrency0 ? price : 1 / price;
}

/** A uint256 with 18 decimals as a decimal string, exactly ("1000566080061092436" -> "1.000566080061092436"). */
export function formatWad(raw: bigint): string {
  const s = raw.toString().padStart(19, '0');
  return `${s.slice(0, -18)}.${s.slice(-18)}`;
}

/** ratio x multiplier, or '' when either is missing. Float precision is enough: the steps watched
 * are dividends of 1e-5 and more. */
export function impliedMultiplier(ratio: number | undefined, multiplier: string | null): string {
  if (ratio === undefined || multiplier === null) return '';
  return (ratio * Number(multiplier)).toFixed(6);
}

/** FROM_BLOCK of --discover: digits only, a positive safe integer. Anything else is an error, so a
 * missing or mistyped value can never turn into an empty scan. */
export function parseFromBlock(raw: string | undefined): number {
  if (raw === undefined || !/^[0-9]+$/.test(raw)) throw new Error(`--discover needs a block number (digits only), got ${raw === undefined ? 'nothing' : JSON.stringify(raw)}`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`--discover needs a positive block number, got ${raw}`);
  return n;
}

export interface PoolsFile { from_block: number; to_block: number; pools: PoolRecord[] }

/** Adds newly found pools to an existing pools file: deduplicated by pool id, the scanned range
 * widened to the earliest from_block, to_block moved to the new head. */
export function mergePools(existing: PoolsFile | null, found: readonly PoolRecord[], fromBlock: number, head: number): PoolsFile {
  const byId = new Map<string, PoolRecord>();
  for (const p of [...(existing?.pools ?? []), ...found]) byId.set(p.pool, p);
  const pools = [...byId.values()].sort((a, b) => a.block - b.block || a.pool.localeCompare(b.pool));
  return { from_block: Math.min(existing?.from_block ?? fromBlock, fromBlock), to_block: head, pools };
}

/** The pool a pair's row is read from: the largest current liquidity, ties to the earliest block.
 * A pool whose liquidity could not be read ranks below any that was read. */
export function deepestPool<T extends { pool: PoolRecord; liquidity: bigint | null }>(candidates: readonly T[]): T | undefined {
  let best: T | undefined;
  for (const c of candidates) {
    if (!best) { best = c; continue; }
    const a = c.liquidity ?? -1n;
    const b = best.liquidity ?? -1n;
    if (a > b || (a === b && c.pool.block < best.pool.block)) best = c;
  }
  return best;
}

/** The JSON body of a 2xx RPC reply; a challenge page or error status says what it was instead of
 * failing inside JSON.parse. */
export function parseRpcReply(status: number, text: string): unknown {
  if (status < 200 || status > 299) throw new Error(`RPC: HTTP ${status}: ${text.replace(/\s+/g, ' ').slice(0, 120)}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`RPC: HTTP ${status} but not JSON (a challenge page?): ${text.replace(/\s+/g, ' ').slice(0, 120)}`);
  }
}

/** Runs `fn`; on failure waits `pauseMs` and tries once more, then gives up with the second error. */
export async function retryOnce<T>(fn: () => Promise<T>, pauseMs: number, onRetry?: (e: Error) => void): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    onRetry?.(e as Error);
    await new Promise((r) => setTimeout(r, pauseMs));
    return fn();
  }
}

export const CSV_HEADER =
  'ts_utc,block,pair,issuer,issuer_address,rh_address,pool,hooks,ratio,lp_fee,liquidity,rh_multiplier_chain,rh_multiplier_list,rh_multiplier_pending,implied_issuer_multiplier\n';

export interface PoolState { ratio: number; lpFee: number; liquidity: bigint }
export interface Row {
  ts: string;
  block: number;
  pair: Pair;
  pool: PoolRecord | null;
  state: PoolState | null;
  chainMultiplier: string | null;
  listed: Pick<RobinhoodAsset, 'currentMultiplier' | 'pendingMultiplier'> | null;
}

export function csvRow(r: Row): string {
  const s = r.state;
  return [
    r.ts, r.block, pairName(r.pair), r.pair.issuer, r.pair.issuerAddress, r.pair.rhAddress,
    r.pool?.pool ?? '', r.pool?.hooks ?? '', s ? s.ratio.toFixed(8) : '', s ? s.lpFee : '', s ? s.liquidity.toString() : '',
    r.chainMultiplier ?? '', r.listed?.currentMultiplier ?? '', r.listed?.pendingMultiplier ?? '',
    impliedMultiplier(s?.ratio, r.chainMultiplier),
  ].join(',') + '\n';
}

export function renderLatest(rows: readonly Row[]): string {
  const lines = [
    `# Issuer-pair parity, ${rows[0]?.ts ?? ''} (block ${rows[0]?.block ?? ''})`,
    '',
    'ratio = price of one issuer token in Robinhood tokens, read on-chain from the pool. implied = ratio x Robinhood multiplier:',
    'the shares per issuer token the pool prices in. A Robinhood multiplier step the pool does not follow moves implied.',
    '',
    '| Pair | Ratio | Robinhood multiplier (chain) | Pending (list) | Implied issuer multiplier |',
    '|---|---|---|---|---|',
  ];
  for (const r of rows) {
    lines.push(`| ${pairName(r.pair)} | ${r.state ? r.state.ratio.toFixed(6) : r.pool ? 'read failed' : 'no pool'} | ` +
      `${r.chainMultiplier ?? 'read failed'} | ${r.listed?.pendingMultiplier || '-'} | ${impliedMultiplier(r.state?.ratio, r.chainMultiplier) || '-'} |`);
  }
  return lines.join('\n') + '\n';
}

async function post(body: unknown): Promise<unknown> {
  const res = await fetch(RH_RPC, {
    method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': USER_AGENT },
    body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
  });
  return parseRpcReply(res.status, await res.text());
}
const warnRetry = (e: Error) => console.error(`${e.message}; retrying once in ${RETRY_PAUSE_MS / 1000} s`);

async function rpcBatch(calls: { method: string; params: unknown[] }[]): Promise<(string | null)[]> {
  const body = calls.map((c, id) => ({ jsonrpc: '2.0', id, ...c }));
  // Under load the public RPC answers a batch with one error object instead of an array: retried too.
  const out = await retryOnce(async () => {
    const reply = (await post(body)) as { id: number; result?: string }[] | { error?: { message?: string } };
    if (!Array.isArray(reply)) throw new Error(`RPC batch: ${reply.error?.message ?? JSON.stringify(reply).slice(0, 200)}`);
    return reply;
  }, RETRY_PAUSE_MS, warnRetry);
  const byId = new Map(out.map((r) => [r.id, r.result]));
  return calls.map((_, i) => {
    const v = byId.get(i);
    return typeof v === 'string' && /^0x[0-9a-f]+$/i.test(v) && v !== '0x' ? v : null;
  });
}

async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  return retryOnce(async () => {
    const j = (await post({ jsonrpc: '2.0', id: 1, method, params })) as { result?: T; error?: { message: string } };
    if (j.error) throw new Error(`${method}: ${j.error.message}`);
    return j.result as T;
  }, RETRY_PAUSE_MS, warnRetry);
}

async function loadPairs(): Promise<Pair[]> {
  const sources = await loadOtherIssuers(path.join(ROOT, 'registry/sources/other-issuers'));
  const tokens: IssuerToken[] = sources.flatMap((s) => s.tokens.map((t) => ({ ...t, issuer: s.issuer })));
  const registry = JSON.parse(await readFile(path.join(ROOT, 'registry/data/robinhood-chain.json'), 'utf8')) as RegistryToken[];
  return issuerPairs(tokens, registry);
}

async function discover(pairs: readonly Pair[], fromBlock: number, out: string): Promise<void> {
  const poolsFile = path.join(out, 'pools.json');
  // An unreadable existing file stops the run: it is never replaced by a partial scan.
  const existing = existsSync(poolsFile) ? (JSON.parse(await readFile(poolsFile, 'utf8')) as PoolsFile) : null;
  const head = Number(BigInt(await rpc<string>('eth_blockNumber', [])));
  const pad = (a: string) => `0x${a.slice(2).padStart(64, '0')}`;
  const lo = [...new Set(pairs.map((p) => pad(p.issuerAddress < p.rhAddress ? p.issuerAddress : p.rhAddress)))];
  const hi = [...new Set(pairs.map((p) => pad(p.issuerAddress < p.rhAddress ? p.rhAddress : p.issuerAddress)))];
  const pools: PoolRecord[] = [];
  for (let b = fromBlock; b <= head; b += LOG_WINDOW) {
    if (b > fromBlock) await new Promise((r) => setTimeout(r, LOG_PACE_MS));
    const logs = await rpc<{ topics: string[]; data: string; blockNumber: string }[]>('eth_getLogs', [{
      address: POOL_MANAGER, fromBlock: `0x${b.toString(16)}`, toBlock: `0x${Math.min(b + LOG_WINDOW - 1, head).toString(16)}`,
      topics: [INITIALIZE_TOPIC, null, lo, hi],
    }]);
    for (const l of logs) {
      const p = poolFromInitialize(l, pairs);
      if (p) pools.push(p);
    }
  }
  const merged = mergePools(existing, pools, fromBlock, head);
  await mkdir(out, { recursive: true });
  await writeFile(poolsFile, JSON.stringify(merged, null, 2) + '\n');
  console.log(`parity discover: blocks ${fromBlock}-${head}, ${pools.length} pools found, ${merged.pools.length} in ${poolsFile} for ${pairs.length} pairs`);
}

async function main() {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const out = path.resolve(ROOT, outIdx >= 0 ? args[outIdx + 1]! : '.superpowers/parity');
  const discIdx = args.indexOf('--discover');
  const fromBlock = discIdx >= 0 ? parseFromBlock(args[discIdx + 1]) : null;
  const pairs = await loadPairs();
  if (fromBlock !== null) return discover(pairs, fromBlock, out);

  const poolsFile = path.join(out, 'pools.json');
  if (!existsSync(poolsFile)) throw new Error(`${poolsFile} is missing: run with --discover FROM_BLOCK first`);
  const pools = (JSON.parse(await readFile(poolsFile, 'utf8')) as PoolsFile).pools;
  const poolsOf = new Map<string, PoolRecord[]>();
  for (const p of [...pools].sort((a, b) => a.block - b.block)) poolsOf.set(p.pair, [...(poolsOf.get(p.pair) ?? []), p]);

  const withPools = pairs.map((p) => ({ p, pools: poolsOf.get(pairName(p)) ?? [] }));
  const calls = [
    { method: 'eth_blockNumber', params: [] as unknown[] },
    ...withPools.flatMap(({ p, pools }) => [
      { method: 'eth_call', params: [{ to: p.rhAddress, data: MULTIPLIER_SELECTOR }, 'latest'] },
      ...pools.flatMap((pool) => [
        { method: 'eth_call', params: [{ to: STATE_VIEW, data: GET_SLOT0 + pool.pool.slice(2) }, 'latest'] },
        { method: 'eth_call', params: [{ to: STATE_VIEW, data: GET_LIQUIDITY + pool.pool.slice(2) }, 'latest'] },
      ]),
    ]),
  ];
  const results = await rpcBatch(calls);
  const block = results[0] ? Number(BigInt(results[0])) : 0;

  const listed = new Map<string, RobinhoodAsset>();
  try {
    const res = await fetch(ROBINHOOD_ASSETS_URL, { headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(20_000) });
    for (const a of parseRobinhoodAssets(await res.json()).assets) listed.set(a.address, a);
  } catch (e) {
    console.error(`Robinhood list: ${(e as Error).message}`);
  }

  const ts = new Date().toISOString().slice(0, 19) + 'Z';
  const rows: Row[] = [];
  let i = 1;
  for (const { p, pools: candidates } of withPools) {
    const m = results[i++];
    const read = candidates.map((pool) => {
      const slot0 = results[i++];
      const liq = results[i++];
      if (!slot0 || !liq) return { pool, liquidity: null, state: null as PoolState | null };
      const sqrt = BigInt(`0x${word(slot0, 0)}`);
      const state: PoolState = { ratio: poolRatio(sqrt, pool.currency0 === p.issuerAddress), lpFee: Number(BigInt(`0x${word(slot0, 3)}`)), liquidity: BigInt(liq) };
      return { pool, liquidity: state.liquidity, state };
    });
    const best = deepestPool(read);
    rows.push({ ts, block, pair: p, pool: best?.pool ?? null, state: best?.state ?? null, chainMultiplier: m ? formatWad(BigInt(m)) : null, listed: listed.get(p.rhAddress) ?? null });
  }

  await mkdir(out, { recursive: true });
  const csv = path.join(out, 'parity.csv');
  if (!existsSync(csv)) await writeFile(csv, CSV_HEADER);
  await appendFile(csv, rows.map(csvRow).join(''));
  await writeFile(path.join(out, 'latest.md'), renderLatest(rows));
  const pending = rows.filter((r) => r.listed?.pendingMultiplier).map((r) => r.pair.rhTicker);
  console.log(`parity watch ${ts} block ${block}: ${rows.filter((r) => r.state).length}/${rows.length} pairs read` +
    `${pending.length ? `, pending multiplier: ${pending.join(' ')}` : ''}; ${csv}`);
}

if (path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1] ?? '')) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
