import { describe, it, expect, beforeAll } from 'vitest';
import { env as rawEnv } from 'cloudflare:test';
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, parseAbi, parseAbiItem, toFunctionSelector } from 'viem';
import { applySchema } from './helpers/schema.js';
import { runTick } from '../src/index.js';
import { ingestTick } from '../src/ingest.js';
import { B20_START_BLOCK, FACTORY, SUPPLY_MANAGER } from '../src/config.js';
import { ROLE_IDS } from '../src/core/abi.js';
import type { Env } from '../src/env.js';
import { PRICES_URL } from '../src/core/market.js';

const db = (rawEnv as { DB: D1Database }).DB;
const HS = 'https://hs.example/query';
const RPC = 'https://rpc.example';
const ENV: Env = { DB: db, BASE_RPC: RPC, HYPERSYNC_URL: HS, HYPERSYNC_TOKEN: 'not-a-real-token' };
const START = B20_START_BLOCK;
const FIN = START + 20_000;
const T0 = 1_790_000_000;
const ZERO = '0x0000000000000000000000000000000000000000';
const T1 = '0xb200000000000000000000c2e324d24d7eecd1fb';
const T2 = '0xb200000000000000000000ab99cfa739e253872b';
const A = '0x00000000000000000000000000000000000000aa';
const CALLER = '0x06fb2c28169d9f82d32339bc652b66558fababa8';
const hex = (n: number | bigint) => '0x' + n.toString(16);
const time = (block: number) => T0 + (block - START) * 2;

interface ChainLog { block: number; logIndex: number; txHash: string; address: string; topics: string[]; data: string; from: string; to: string }

const ev = (sig: string) => parseAbiItem(sig) as any;
const TRANSFER = ev('event Transfer(address indexed from, address indexed to, uint256 amount)');
const CREATED = ev('event Created(address indexed token, address indexed to, uint256 amount, string mintId)');
const CONFIGURED = ev('event CallerConfigured(address indexed token, address indexed caller, uint256 amount, uint256 interval)');
const GRANTED = ev('event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)');
const B20CREATED = ev('event B20Created(address indexed token, uint8 indexed variant, string name, string symbol, uint8 decimals, bytes variantEventParams)');

function mk(event: any, args: Record<string, unknown>, data: { types: string[]; values: unknown[] }, o: Omit<ChainLog, 'topics' | 'data'>): ChainLog {
  const topics = encodeEventTopics({ abi: [event], eventName: event.name, args } as any) as string[];
  return { ...o, topics, data: encodeAbiParameters(data.types.map((t) => ({ type: t })), data.values as any) };
}

/** A token's creation, its MINT_ROLE grant, its allowance and one mint with its Created, at `base`. */
function tokenHistory(token: string, base: number, amount: bigint, tag: string): ChainLog[] {
  const tx = (n: number) => '0x' + (tag + n.toString()).padStart(64, '0');
  return [
    mk(B20CREATED, { token, variant: 0 }, { types: ['string', 'string', 'uint8', 'bytes'], values: ['n', 's', 8, '0x'] }, { block: base, logIndex: 0, txHash: tx(1), address: FACTORY, from: A, to: FACTORY }),
    mk(GRANTED, { role: ROLE_IDS.MINT_ROLE, account: SUPPLY_MANAGER, sender: A }, { types: [], values: [] }, { block: base + 1, logIndex: 0, txHash: tx(2), address: token, from: A, to: token }),
    mk(CONFIGURED, { token, caller: CALLER }, { types: ['uint256', 'uint256'], values: [1_000n * 10n ** 8n, 86_400n] }, { block: base + 2, logIndex: 0, txHash: tx(3), address: SUPPLY_MANAGER, from: A, to: SUPPLY_MANAGER }),
    mk(TRANSFER, { from: ZERO, to: A }, { types: ['uint256'], values: [amount] }, { block: base + 10, logIndex: 0, txHash: tx(4), address: token, from: CALLER, to: SUPPLY_MANAGER }),
    mk(CREATED, { token, to: A }, { types: ['uint256', 'string'], values: [amount, 'm-' + tag] }, { block: base + 10, logIndex: 1, txHash: tx(4), address: SUPPLY_MANAGER, from: CALLER, to: SUPPLY_MANAGER }),
  ];
}

interface World {
  logs: ChainLog[];
  finalized: number;
  supply: Map<string, bigint>;
  listed: { symbol: string; address: string; total_supply?: string }[];
  hsSpan: number;
  rpcStatus?: number;
  /** Only eth_call answers this status: the finalized block still reads. */
  ethCallStatus?: number;
  /** HyperSync answers its logs without their blocks, so no log has a block time. */
  hsDropBlockTimes?: boolean;
  /** Every RPC request throws this message, as a failed fetch does, built from the request URL. */
  throwRpcWith?: (url: string) => string;
  /** Runs inside each HyperSync call, before it answers: something another tick does meanwhile. */
  duringHs?: () => Promise<void>;
  /** DefiLlama's status: 200 answers a price for every address asked. */
  priceStatus?: number;
  calls: { hs: number; rpc: number; list: number; getLogs: number; ethCall: number; prices: number };
}

function world(over: Partial<World> = {}): World {
  return {
    logs: [...tokenHistory(T1, START, 100n, 'a'), ...tokenHistory(T2, START + 20, 50n, 'b')],
    finalized: FIN,
    supply: new Map([[T1, 100n], [T2, 50n]]),
    listed: [{ symbol: 'AAPLc', address: T1, total_supply: '0.000001' }, { symbol: 'MSFTc', address: T2, total_supply: '0.0000005' }],
    hsSpan: 1_000_000,
    calls: { hs: 0, rpc: 0, list: 0, getLogs: 0, ethCall: 0, prices: 0 },
    ...over,
  };
}

function matches(l: ChainLog, sel: { address: string[]; topics: (string[] | null)[] }): boolean {
  if (!sel.address.includes(l.address)) return false;
  return sel.topics.every((want, i) => !want || want.length === 0 || want.includes(l.topics[i] ?? ''));
}

const MC_ABI = parseAbi(['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[])']);
const SEL_TOTAL_SUPPLY = toFunctionSelector('function totalSupply()');
const SEL_EFFECTIVE_AT = toFunctionSelector('function effectiveAt()');

function fetchFor(w: World): typeof fetch {
  return (async (url: RequestInfo | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.startsWith('https://api.coinbase.com')) {
      w.calls.list++;
      return Response.json({ tokens: w.listed.map((t) => ({ contract_address: t.address, symbol: t.symbol, name: t.symbol, decimals: 8, multiplier: '1', ...(t.total_supply ? { total_supply: t.total_supply } : {}) })) });
    }
    if (u.startsWith(PRICES_URL)) {
      w.calls.prices++;
      if (w.priceStatus && w.priceStatus !== 200) return new Response('slow down', { status: w.priceStatus });
      // Ten minutes before nowOn(7), the market tests' tick: a price from after the read is dropped.
      const timestamp = Date.parse('2026-11-07T00:00:00.000Z') / 1000;
      return Response.json({ coins: Object.fromEntries(u.slice(PRICES_URL.length).split(',').map((coin) => [coin, { price: 10, timestamp }])) });
    }
    const body = JSON.parse(String(init?.body));
    if (u === HS) {
      w.calls.hs++;
      await w.duringHs?.();
      const end = Math.min(body.to_block, body.from_block + w.hsSpan);
      const hits = w.logs.filter((l) => l.block >= body.from_block && l.block < end && body.logs.some((s: any) => matches(l, s)));
      return Response.json({
        data: [{
          logs: hits.map((l) => ({ block_number: l.block, transaction_hash: l.txHash, log_index: l.logIndex, address: l.address, data: l.data, topic0: l.topics[0], topic1: l.topics[1], topic2: l.topics[2], topic3: l.topics[3] })),
          transactions: hits.map((l) => ({ block_number: l.block, hash: l.txHash, from: l.from, to: l.to })),
          blocks: w.hsDropBlockTimes ? [] : hits.map((l) => ({ number: l.block, timestamp: hex(time(l.block)) })),
        }],
        next_block: end,
        archive_height: w.finalized + 100,
      });
    }
    w.calls.rpc++;
    if (w.throwRpcWith) throw new TypeError(w.throwRpcWith(u));
    if (w.rpcStatus) return new Response('busy', { status: w.rpcStatus });
    if (!Array.isArray(body) && body.method === 'eth_call') {
      w.calls.ethCall++;
      if (w.ethCallStatus) return new Response('busy', { status: w.ethCallStatus });
    }
    const one = (r: any): any => {
      if (r.method === 'eth_getBlockByNumber') {
        const n = r.params[0] === 'finalized' ? w.finalized : Number(BigInt(r.params[0]));
        return { jsonrpc: '2.0', id: r.id, result: { number: hex(n), timestamp: hex(time(n)) } };
      }
      if (r.method === 'eth_getTransactionByHash') {
        const l = w.logs.find((x) => x.txHash === r.params[0]);
        return { jsonrpc: '2.0', id: r.id, result: { hash: r.params[0], from: l?.from, to: l?.to } };
      }
      if (r.method === 'eth_getLogs') {
        w.calls.getLogs++;
        const p = r.params[0];
        const from = Number(BigInt(p.fromBlock));
        const to = Number(BigInt(p.toBlock));
        const hits = w.logs.filter((l) => l.block >= from && l.block <= to && matches(l, { address: p.address, topics: p.topics }));
        return { jsonrpc: '2.0', id: r.id, result: hits.map((l) => ({ address: l.address, topics: l.topics, data: l.data, blockNumber: hex(l.block), transactionHash: l.txHash, logIndex: hex(l.logIndex) })) };
      }
      if (r.method === 'eth_call') {
        const { args } = decodeFunctionData({ abi: MC_ABI, data: r.params[0].data });
        // totalSupply from the world, effectiveAt 0 (nothing pending), both multipliers 1e18.
        const results = (args[0] as readonly { target: string; callData: string }[]).map((c) => {
          const sel = c.callData.slice(0, 10);
          const value = sel === SEL_TOTAL_SUPPLY ? w.supply.get(c.target.toLowerCase()) ?? 0n : sel === SEL_EFFECTIVE_AT ? 0n : 10n ** 18n;
          return { success: true, returnData: encodeAbiParameters([{ type: 'uint256' }], [value]) };
        });
        return { jsonrpc: '2.0', id: r.id, result: encodeFunctionResult({ abi: MC_ABI, functionName: 'aggregate3', result: results as any }) };
      }
      throw new Error('unexpected ' + r.method);
    };
    return Response.json(Array.isArray(body) ? body.map((r: any) => one(r)) : one(body));
  }) as typeof fetch;
}

const deps = (w: World) => ({ fetchFn: fetchFor(w), sleepFn: async () => {} });

/** D1 calls count as subrequests: each statement run, and each batch, is one. */
function countingDb(d1: D1Database, counter: { n: number }): D1Database {
  const wrap = (st: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(st, {
      get(target, prop) {
        if (prop === 'bind') return (...a: unknown[]) => wrap((target as any).bind(...a));
        if (prop === 'first' || prop === 'all' || prop === 'run' || prop === 'raw') return (...a: unknown[]) => (counter.n++, (target as any)[prop](...a));
        const v = (target as any)[prop];
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
  return new Proxy(d1, {
    get(target, prop) {
      if (prop === 'prepare') return (sql: string) => wrap(target.prepare(sql));
      if (prop === 'batch') return (stmts: D1PreparedStatement[]) => (counter.n++, target.batch(stmts));
      const v = (target as any)[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}
const nowOn = (day: number) => `2026-11-${String(day).padStart(2, '0')}T00:10:00.000Z`;
const cursor = async () => (await db.prepare('SELECT last_block FROM b20_cursor WHERE id = 1').first<{ last_block: number }>())?.last_block;
const count = async (sql: string) => (await db.prepare(sql).first<{ n: number }>())?.n ?? 0;

describe('the B20 tick', () => {
  beforeAll(async () => {
    await applySchema(db);
  });

  it('the first tick backfills from the start block with HyperSync and writes the cursor', async () => {
    const w = world();
    await runTick(ENV, deps(w), nowOn(7));
    expect(await cursor()).toBe(FIN);
    expect(w.calls.hs).toBeGreaterThan(0);
    expect(await count('SELECT COUNT(*) AS n FROM b20_logs')).toBe(10);
    const events = (await db.prepare('SELECT DISTINCT event FROM b20_logs ORDER BY event').all<{ event: string }>()).results.map((r) => r.event);
    expect(events).toEqual(['B20Created', 'CallerConfigured', 'Created', 'RoleGranted', 'Transfer']);
    const subjects = (await db.prepare("SELECT DISTINCT subject FROM b20_logs WHERE event = 'Created'").all<{ subject: string }>()).results.map((r) => r.subject).sort();
    expect(subjects).toEqual([T1, T2].sort());
  });

  it('a partial HyperSync page advances the cursor only to next_block - 1', async () => {
    const w = world({ hsSpan: 1_000 });
    await db.prepare("INSERT INTO b20_tokens (address, symbol, name, decimals, first_seen_at, last_listed_at, backfilled_to, backfill_target) VALUES (?, 'AAPLc', 'x', 8, 'x', 'x', ?, ?)").bind(T1, START - 1, START - 1).run();
    await ingestTick(db, ENV, deps(w), FIN, new Map());
    expect(await cursor()).toBe(START - 1 + 5 * 1_000);
    expect(w.calls.hs).toBe(5);
  });

  it('a finalized block at or below the cursor ingests nothing', async () => {
    const w = world();
    await db.prepare("INSERT INTO b20_cursor (id, start_block, last_block, updated_at) VALUES (1, ?, ?, 'x')").bind(START, FIN).run();
    await ingestTick(db, ENV, deps(w), FIN, new Map());
    expect(await cursor()).toBe(FIN);
    expect(w.calls.getLogs + w.calls.hs).toBe(0);
    await ingestTick(db, ENV, deps(w), FIN - 50, new Map());
    expect(await cursor()).toBe(FIN);
    expect(w.calls.getLogs + w.calls.hs).toBe(0);
  });

  it('near the head the tail also comes from HyperSync: the RPC serves no eth_getLogs', async () => {
    const w = world();
    w.logs.push(...tokenHistory(T1, FIN - 40, 7n, 'c').slice(3));
    await db.prepare("INSERT INTO b20_tokens (address, symbol, name, decimals, first_seen_at, last_listed_at, backfilled_to, backfill_target) VALUES (?, 'AAPLc', 'x', 8, 'x', 'x', ?, ?)").bind(T1, START - 1, START - 1).run();
    await db.prepare("INSERT INTO b20_cursor (id, start_block, last_block, updated_at) VALUES (1, ?, ?, 'x')").bind(START, FIN - 100).run();
    await ingestTick(db, ENV, deps(w), FIN, new Map());
    expect(w.calls.getLogs).toBe(0);
    expect(w.calls.hs).toBeGreaterThan(0);
    expect(await cursor()).toBe(FIN);
    expect(await count("SELECT COUNT(*) AS n FROM b20_logs WHERE event = 'Created' AND tx_from IS NOT NULL")).toBe(1);
  });

  it('replaying the same range inserts nothing new', async () => {
    const w = world();
    await runTick(ENV, deps(w), nowOn(7));
    const n = await count('SELECT COUNT(*) AS n FROM b20_logs');
    await db.prepare('UPDATE b20_cursor SET last_block = ?').bind(START - 1).run();
    await ingestTick(db, ENV, deps(w), FIN, new Map());
    expect(await count('SELECT COUNT(*) AS n FROM b20_logs')).toBe(n);
  });

  it("a token its listed sibling's creator made is tracked off the list for its logs only, until it is listed", async () => {
    const w = world({ listed: [{ symbol: 'AAPLc', address: T1, total_supply: '0.000001' }] });
    await runTick(ENV, deps(w), nowOn(7));
    // Same creator as T1: tracked off the list, backfilled for its logs, no state read and no checks.
    expect(await count(`SELECT COUNT(*) AS n FROM b20_off_list WHERE address = '${T2}'`)).toBe(1);
    expect(await count(`SELECT COUNT(*) AS n FROM b20_logs WHERE address = '${T2}' AND event = 'Transfer'`)).toBe(1);
    expect(await count(`SELECT COUNT(*) AS n FROM b20_state WHERE address = '${T2}'`)).toBe(0);
    expect(await count(`SELECT COUNT(*) AS n FROM b20_checks WHERE address = '${T2}'`)).toBe(0);
    w.listed.push({ symbol: 'MSFTc', address: T2, total_supply: '0.0000005' });
    await runTick(ENV, deps(w), nowOn(8));
    expect(await count(`SELECT COUNT(*) AS n FROM b20_off_list WHERE address = '${T2}'`)).toBe(0);
    const t2 = await db.prepare('SELECT backfilled_to, backfill_target FROM b20_tokens WHERE address = ?').bind(T2).first<any>();
    expect(t2.backfilled_to).toBe(t2.backfill_target);
    const supply = await db.prepare("SELECT result FROM b20_checks WHERE address = ? AND check_name = 'supply'").bind(T2).first<{ result: string }>();
    expect(JSON.parse(supply!.result).status).toBe('match');
  });

  it('state is written only when it changes', async () => {
    const w = world();
    await runTick(ENV, deps(w), nowOn(7));
    w.finalized = FIN + 10;
    await runTick(ENV, deps(w), nowOn(7));
    expect(await count(`SELECT COUNT(*) AS n FROM b20_state WHERE address = '${T1}'`)).toBe(1);
    w.supply.set(T1, 101n);
    w.finalized = FIN + 20;
    await runTick(ENV, deps(w), nowOn(7));
    expect(await count(`SELECT COUNT(*) AS n FROM b20_state WHERE address = '${T1}'`)).toBe(2);
  });

  it('checks rows exist for every tracked token after a tick, with as_of_block = finalized', async () => {
    const w = world();
    await runTick(ENV, deps(w), nowOn(7));
    const rows = (await db.prepare('SELECT address, check_name, as_of_block, result FROM b20_checks ORDER BY address, check_name').all<any>()).results;
    expect(rows).toHaveLength(12);
    expect(rows.every((r) => r.as_of_block === FIN)).toBe(true);
    const supply = rows.filter((r) => r.check_name === 'supply').map((r) => JSON.parse(r.result).status);
    expect(supply).toEqual(['match', 'match']);
    const mintPath = JSON.parse(rows.find((r) => r.address === T1 && r.check_name === 'mint_path').result);
    expect(mintPath).toMatchObject({ mints: 1, with_created: 1, without_created: [] });
    const allowance = JSON.parse(rows.find((r) => r.address === T1 && r.check_name === 'allowance').result);
    expect(allowance.callers[0]).toMatchObject({ caller: CALLER, interval_s: 86_400, max_per_window: String(2_000n * 10n ** 8n) });
    const roles = JSON.parse(rows.find((r) => r.address === T1 && r.check_name === 'roles').result);
    expect(roles.token.holders.MINT_ROLE).toEqual([SUPPLY_MANAGER]);
    // The admin check is kept as its count: each token's list repeats the supply manager's global acts and
    // its policies' events (173 lists held 50.2 MB on 2026-12-02), and only the count is read.
    for (const r of rows.filter((x) => x.check_name === 'admin')) expect(JSON.parse(r.result)).toEqual({ events: expect.any(Number) });
  });

  it('an RpcRefused records last_error and the handler does not throw', async () => {
    const w = world({ rpcStatus: 429 });
    await expect(runTick(ENV, deps(w), nowOn(7))).resolves.toBeUndefined();
    const err = await db.prepare("SELECT value FROM b20_meta WHERE key = 'last_error'").first<{ value: string }>();
    expect(err?.value).toMatch(/RPC/);
  });

  it('an error carrying the RPC URL or its key is stored without them', async () => {
    const KEY = 'k3yN0tReal0123456789abcdef';
    const keyed = `https://base-mainnet.example/v2/${KEY}`;
    const w = world({ throwRpcWith: (u) => `fetch failed for ${u} (key ${KEY} rejected)` });
    await expect(runTick({ ...ENV, BASE_RPC: keyed }, deps(w), nowOn(7))).resolves.toBeUndefined();
    const err = (await db.prepare("SELECT value FROM b20_meta WHERE key = 'last_error'").first<{ value: string }>())?.value ?? '';
    expect(err).toMatch(/finalized block: fetch failed for <BASE_RPC>/);
    expect(err).not.toContain(KEY);
  });

  it('a failing summary store does not fail the tick', async () => {
    const w = world();
    await runTick(ENV, deps(w), nowOn(7));
    await db.prepare("UPDATE b20_checks SET result = 'not json' WHERE check_name = 'supply'").run();
    await db.prepare('DELETE FROM b20_public_summary').run();
    await expect(runTick(ENV, deps(w), nowOn(7))).resolves.toBeUndefined();
    const err = (await db.prepare("SELECT value FROM b20_meta WHERE key = 'last_error'").first<{ value: string }>())?.value ?? '';
    expect(err).toMatch(/summary: /);
    expect(await cursor()).toBe(FIN);
    expect(await count('SELECT COUNT(*) AS n FROM b20_public_summary')).toBe(0);
  });

  // One refusal stops the tick's RPC use: after the state read is refused, the allowance read is not tried.
  it('a refused state read stops the tick from reading the allowances', async () => {
    const w = world({ ethCallStatus: 429 });
    await runTick(ENV, deps(w), nowOn(7));
    // readState's attempt and its one retry, nothing after.
    expect(w.calls.ethCall).toBe(2);
    const err = (await db.prepare("SELECT value FROM b20_meta WHERE key = 'last_error'").first<{ value: string }>())?.value ?? '';
    expect(err).toMatch(/state: /);
    expect(err).not.toMatch(/allowance: /);
  });

  // The reason a rebuild was due (a check run, an allowance read) is spent once the tick ends: a rebuild
  // that failed is owed to the next tick.
  it('a summary that failed to store is rebuilt on the next tick, even with nothing new', async () => {
    const w = world();
    // All three ticks on one day: a new list day would rebuild the summary by itself.
    const at = (m: number) => `2026-11-08T00:${String(m).padStart(2, '0')}:00.000Z`;
    await runTick(ENV, deps(w), at(10));
    await db.prepare('DELETE FROM b20_checks WHERE address = ?').bind(T1).run();
    // The summary is written in a batch with its inputs: a batch holding that write fails as one.
    const failing = { run: async () => { throw new Error('D1 write failed'); } };
    const failingWrites = new Proxy(db, {
      get(t, prop) {
        if (prop === 'prepare')
          return (sql: string) => (/INSERT INTO b20_public_summary/.test(sql) ? ({ bind: () => failing } as unknown as D1PreparedStatement) : t.prepare(sql));
        if (prop === 'batch')
          return async (stmts: D1PreparedStatement[]) => {
            if (stmts.some((st) => (st as unknown) === failing)) throw new Error('D1 write failed');
            return t.batch(stmts);
          };
        const v = (t as any)[prop];
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    await runTick({ ...ENV, DB: failingWrites }, deps(w), at(20));
    expect((await db.prepare("SELECT value FROM b20_meta WHERE key = 'last_error'").first<{ value: string }>())?.value).toMatch(/summary: D1 write failed/);
    await runTick(ENV, deps(w), at(30));
    expect((await db.prepare('SELECT built_at FROM b20_public_summary WHERE id = 1').first<{ built_at: string }>())?.built_at).toBe(at(30));
    expect(await count("SELECT COUNT(*) AS n FROM b20_meta WHERE key = 'summary_dirty'")).toBe(0);
  });

  it('a tick reads DefiLlama once an hour and keeps the market row', async () => {
    const w = world();
    await runTick(ENV, deps(w), nowOn(7));
    expect(w.calls.prices).toBe(1);
    const m = JSON.parse((await db.prepare('SELECT json FROM b20_market WHERE id = 1').first<{ json: string }>())!.json);
    expect([m.tokens, m.priced, m.source]).toEqual([2, 2, 'DefiLlama']);
  });

  it("DefiLlama refusing is the market's error, not the tick's", async () => {
    const w = world({ priceStatus: 429 });
    await runTick(ENV, deps(w), nowOn(7));
    const meta = Object.fromEntries(((await db.prepare("SELECT key, value FROM b20_meta WHERE key IN ('last_error', 'market_error')").all<{ key: string; value: string }>()).results ?? []).map((r) => [r.key, r.value]));
    expect(meta.last_error).toBe('');
    expect(meta.market_error).toContain('DefiLlama HTTP 429');
  });

  it('a tick keeps the public summary', async () => {
    const w = world();
    await runTick(ENV, deps(w), nowOn(7));
    const row = await db.prepare('SELECT json FROM b20_public_summary WHERE id = 1').first<{ json: string }>();
    const doc = JSON.parse(row!.json);
    expect(doc.tokens.map((t: any) => t.address).sort()).toEqual([T1, T2].sort());
    expect(doc.tokens.every((t: any) => t.checks_as_of_block === FIN)).toBe(true);
  });

  it('a tick stays within 50 subrequests, D1 calls included', async () => {
    const tokens = Array.from({ length: 71 }, (_, i) => '0xb2' + (i + 1).toString(16).padStart(38, '0'));
    const w = world({ listed: tokens.map((a, i) => ({ symbol: `S${i}c`, address: a, total_supply: '1' })), supply: new Map(tokens.map((a) => [a, 0n])) });
    w.logs = [];
    const counter = { n: 0 };
    const f = fetchFor(w);
    const counting = (async (u: RequestInfo | URL, i?: RequestInit) => (counter.n++, f(u, i))) as typeof fetch;
    const env = { ...ENV, DB: countingDb(db, counter) };
    await runTick(env, { fetchFn: counting, sleepFn: async () => {} }, nowOn(7));
    expect(counter.n).toBeLessThanOrEqual(50);
    // 300 tokens off the list, tracked for their logs only, add no state read and no check.
    await db.batch(Array.from({ length: 300 }, (_, i) => '0xb2' + (i + 1000).toString(16).padStart(38, '0')).flatMap((a) => [
      db.prepare("INSERT INTO b20_tokens (address, symbol, name, decimals, paused_features, backfilled_to, backfill_target, first_seen_at, last_listed_at) VALUES (?, 'X', 'x', 8, '[]', ?, ?, 'x', '')").bind(a, FIN, FIN),
      db.prepare("INSERT INTO b20_off_list (address, creator, created_block, found_at) VALUES (?, ?, 1, 'x')").bind(a, A),
    ]));
    counter.n = 0;
    await runTick(env, { fetchFn: counting, sleepFn: async () => {} }, nowOn(7));
    expect(counter.n).toBeLessThanOrEqual(50);
    // Near the head, a tail tick too.
    counter.n = 0;
    w.finalized = FIN + 300;
    await runTick(env, { fetchFn: counting, sleepFn: async () => {} }, nowOn(7));
    expect(counter.n).toBeLessThanOrEqual(50);
  });

  it('a HyperSync page without block times near the head leaves the cursor in place and stores nothing', async () => {
    const w = world({ hsDropBlockTimes: true });
    w.logs.push(...tokenHistory(T1, FIN - 40, 7n, 'd').slice(3));
    w.logs.push(...tokenHistory(T1, FIN - 20, 8n, 'e').slice(3));
    await db.prepare("INSERT INTO b20_tokens (address, symbol, name, decimals, first_seen_at, last_listed_at, backfilled_to, backfill_target) VALUES (?, 'AAPLc', 'x', 8, 'x', 'x', ?, ?)").bind(T1, START - 1, START - 1).run();
    await db.prepare("INSERT INTO b20_cursor (id, start_block, last_block, updated_at) VALUES (1, ?, ?, 'x')").bind(START, FIN - 100).run();
    await expect(ingestTick(db, ENV, deps(w), FIN, new Map())).rejects.toThrow();
    expect(await cursor()).toBe(FIN - 100);
    expect(await count('SELECT COUNT(*) AS n FROM b20_logs')).toBe(0);
  });

  it("a supply-manager change re-runs every ready token's checks", async () => {
    const w = world();
    await runTick(ENV, deps(w), nowOn(7));
    w.logs.push(mk(GRANTED, { role: ROLE_IDS.MINT_ROLE, account: A, sender: A }, { types: [], values: [] }, { block: FIN + 5, logIndex: 0, txHash: '0x' + 'f1'.repeat(32), address: SUPPLY_MANAGER, from: A, to: SUPPLY_MANAGER }));
    w.finalized = FIN + 10;
    await runTick(ENV, deps(w), nowOn(7));
    const rows = (await db.prepare("SELECT address, as_of_block, result FROM b20_checks WHERE check_name = 'roles'").all<any>()).results;
    expect(rows.map((r) => r.as_of_block)).toEqual([FIN + 10, FIN + 10]);
    expect(rows.every((r) => JSON.parse(r.result).supply_manager.holders.MINT_ROLE.includes(A))).toBe(true);
  });

  it('logs that cannot be decoded are counted per address in b20_meta', async () => {
    const w = world();
    w.logs.push({ block: START + 30, logIndex: 0, txHash: '0x' + 'e9'.repeat(32), address: SUPPLY_MANAGER, topics: ['0x' + '77'.repeat(32)], data: '0x', from: A, to: SUPPLY_MANAGER });
    await runTick(ENV, deps(w), nowOn(7));
    const meta = await db.prepare("SELECT value FROM b20_meta WHERE key = 'undecoded_logs'").first<{ value: string }>();
    expect(JSON.parse(meta!.value)).toEqual({ [SUPPLY_MANAGER]: 1 });
  });

  it('a token listed while a page is in flight stops the cursor from passing it', async () => {
    const w = world();
    await db.prepare("INSERT INTO b20_tokens (address, symbol, name, decimals, first_seen_at, last_listed_at, backfilled_to, backfill_target) VALUES (?, 'AAPLc', 'x', 8, 'x', 'x', ?, ?)").bind(T1, START - 1, START - 1).run();
    let once = false;
    w.duringHs = async () => {
      if (once) return;
      once = true;
      await db.prepare("INSERT INTO b20_tokens (address, symbol, name, decimals, first_seen_at, last_listed_at, backfilled_to, backfill_target) VALUES (?, 'MSFTc', 'x', 8, 'x', 'x', ?, ?)").bind(T2, START - 1, START - 1).run();
    };
    await ingestTick(db, ENV, deps(w), FIN, new Map());
    // The page fetched without T2 is not used to move the cursor; the next page, built with T2, is.
    expect(await count(`SELECT COUNT(*) AS n FROM b20_logs WHERE address = '${T2}'`)).toBe(2);
    expect(await cursor()).toBe(FIN);
  });

  it('a token whose checks fell behind its stored logs is re-checked on a later tick', async () => {
    const w = world();
    await runTick(ENV, deps(w), nowOn(7));
    w.logs.push(mk(GRANTED, { role: ROLE_IDS.MINT_ROLE, account: A, sender: A }, { types: [], values: [] }, { block: FIN + 5, logIndex: 0, txHash: '0x' + 'f2'.repeat(32), address: T1, from: A, to: T1 }));
    // A long gap: HyperSync pages cannot reach the finalized block in one tick, so no check runs then.
    w.finalized = FIN + 10_000;
    w.hsSpan = 1_000;
    await runTick(ENV, deps(w), nowOn(7));
    expect(await cursor()).toBeLessThan(w.finalized);
    w.hsSpan = 1_000_000;
    await runTick(ENV, deps(w), nowOn(7));
    const roles = await db.prepare("SELECT as_of_block, result FROM b20_checks WHERE address = ? AND check_name = 'roles'").bind(T1).first<any>();
    expect(roles.as_of_block).toBe(FIN + 10_000);
    expect(JSON.parse(roles.result).token.holders.MINT_ROLE).toContain(A);
  });
});
