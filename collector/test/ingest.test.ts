import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { createPublicClient, custom, numberToHex, HttpRequestError, RpcRequestError } from 'viem';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';
import { ingest, writeChunk, classify, TRANSFER_TOPIC, type TokenByAddr } from '../src/ingest.js';
import { PLATFORM_TREASURY_ADDRESSES, PLATFORM_REDEMPTION_ADDRESSES } from '../src/registry.gen.js';

// No-op sleep for `ingest`'s sleepFn, avoiding real 400ms/18s waits in the 429-retry tests.
async function noSleep(_ms: number): Promise<void> {}

// Real 429-shaped errors, as the non-batch logs client throws: HttpRequestError (`.status`) for a
// plain HTTP 429, RpcRequestError (`.code`) for a 429 in a JSON-RPC error body.
function http429(): HttpRequestError {
  return new HttpRequestError({ body: {}, status: 429, url: 'https://rpc.example', details: 'Too Many Requests' });
}
function rpc429(): RpcRequestError {
  // `.code` is what `is429` checks; the message also carries "429" so the stall-message assertion reads naturally.
  return new RpcRequestError({
    body: {},
    error: { code: 429, message: '429 Too Many Requests — rate limited' },
    url: 'https://rpc.example',
  });
}

const ZERO = '0x0000000000000000000000000000000000000000';
const ZERO_TOPIC = '0x' + '0'.repeat(64);
const TREASURY = '0x7777777777777777777777777777777777777a77';
const RECIPIENT = '0x1111111111111111111111111111111111111a11';
const SENDER = '0x2222222222222222222222222222222222222a22';
const OTHER = '0x3333333333333333333333333333333333333a33';
const TOKEN_A = '0x9999999999999999999999999999999999999a99';

function addrTopic(addr: string): string {
  return '0x' + addr.slice(2).toLowerCase().padStart(64, '0');
}

/** The token's own treasury, then the platform-wide sets the queries always add. */
const OPERATIONAL_TOPICS = [TREASURY, ...PLATFORM_TREASURY_ADDRESSES, ...PLATFORM_REDEMPTION_ADDRESSES].map(addrTopic);

function valueData(v: bigint): string {
  return '0x' + v.toString(16).padStart(64, '0');
}

function hash(seed: string): string {
  return '0x' + seed.padEnd(64, '0').slice(0, 64);
}

function rawLog(opts: { from: string; to: string; tx: string; logIndex: bigint; value: bigint; block?: bigint }) {
  return {
    address: TOKEN_A,
    blockHash: hash('block' + (opts.block ?? 101n).toString()),
    blockNumber: numberToHex(opts.block ?? 101n),
    data: valueData(opts.value),
    logIndex: numberToHex(opts.logIndex),
    topics: [TRANSFER_TOPIC, addrTopic(opts.from), addrTopic(opts.to)],
    transactionHash: hash(opts.tx),
  };
}

/** Classifies an eth_getLogs request's `topics` as one of ingest.ts's four queries:
 * mints [TRANSFER, ZERO], burns [TRANSFER, null, ZERO], from-treasury [TRANSFER, [...]], to-treasury [TRANSFER, null, [...]]. */
function queryKind(topics: any[]): 'mints' | 'burns' | 'from-treasury' | 'to-treasury' {
  if (topics.length === 2 && topics[1] === ZERO_TOPIC) return 'mints';
  if (topics.length === 3 && topics[1] === null && topics[2] === ZERO_TOPIC) return 'burns';
  if (topics.length === 2 && Array.isArray(topics[1])) return 'from-treasury';
  if (topics.length === 3 && topics[1] === null && Array.isArray(topics[2])) return 'to-treasury';
  throw new Error(`unrecognized v2 query shape: ${JSON.stringify(topics)}`);
}

interface MockHandlers {
  mints?: (params: any) => any[] | Promise<any[]>;
  burns?: (params: any) => any[] | Promise<any[]>;
  'from-treasury'?: (params: any) => any[] | Promise<any[]>;
  'to-treasury'?: (params: any) => any[] | Promise<any[]>;
  getBlock?: (blockHex: string) => { hash: string };
}

function mockClient(handlers: MockHandlers) {
  return createPublicClient({
    transport: custom({
      request: async ({ method, params }: any) => {
        if (method === 'eth_getLogs') {
          const kind = queryKind(params[0].topics);
          const handler = handlers[kind];
          return handler ? handler(params[0]) : [];
        }
        if (method === 'eth_getBlockByNumber') {
          if (!handlers.getBlock) throw new Error(`unmocked eth_getBlockByNumber ${JSON.stringify(params)}`);
          return handlers.getBlock(params[0]);
        }
        throw new Error(`unmocked method ${method}`);
      },
    }),
  });
}

async function resetDb() {
  const statements = (schema as string)
    .split(';')
    .map((s: string) => s.trim())
    .filter((s: string) => s.length > 0)
    .map((s: string) => s.replace(/\s+/g, ' '));
  for (const stmt of statements) {
    await env.DB.exec(stmt);
  }
  await env.DB.exec('DELETE FROM events');
  await env.DB.exec('DELETE FROM cursors');
  await env.DB.exec('DELETE FROM token_history_proof');
  await env.DB.exec('DELETE FROM token_days');
  await env.DB.exec('DELETE FROM public_token_series');
  await env.DB.exec('DELETE FROM tokens');
  await env.DB.exec('DELETE FROM ticks');
}

async function seedToken(id: number, address: string) {
  await env.DB.prepare(
    'INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (?, ?, ?, ?, ?, ?)'
  )
    .bind(id, address, 'TEST', 18, 'unknown', '[]')
    .run();
}

async function seedCursor(lastBlock: number, lastBlockHash: string) {
  await env.DB.prepare('INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, ?, ?, ?)')
    .bind(lastBlock, lastBlockHash, new Date().toISOString())
    .run();
}

describe('classify — separate emission/redemption roles', () => {
  const EMISSION = '0x7777777777777777777777777777777777777a77';
  const REDEMPTION = '0x4444444444444444444444444444444444444a44';
  const USER = '0x5555555555555555555555555555555555555a55';

  it('from=ZERO -> mint, regardless of the destination (mint precedes every set check)', () => {
    expect(classify(ZERO, EMISSION, [EMISSION], [REDEMPTION])).toBe('mint');
    expect(classify(ZERO, REDEMPTION, [EMISSION], [REDEMPTION])).toBe('mint');
    expect(classify(ZERO, USER, [EMISSION], [REDEMPTION])).toBe('mint');
  });

  it('to=ZERO is a burn, even from the redemption or emission address', () => {
    expect(classify(REDEMPTION, ZERO, [EMISSION], [REDEMPTION])).toBe('burn');
    expect(classify(EMISSION, ZERO, [EMISSION], [REDEMPTION])).toBe('burn');
    expect(classify(USER, ZERO, [EMISSION], [REDEMPTION])).toBe('burn');
  });

  it('from in emission set -> issue', () => {
    expect(classify(EMISSION, USER, [EMISSION], [REDEMPTION])).toBe('issue');
  });

  it('to in emission set -> redeem', () => {
    expect(classify(USER, EMISSION, [EMISSION], [REDEMPTION])).toBe('redeem');
  });

  it('to in redemption set -> redeem', () => {
    expect(classify(USER, REDEMPTION, [EMISSION], [REDEMPTION])).toBe('redeem');
  });

  it('a non-burn move out of the redemption address is a transfer, never issue', () => {
    expect(classify(REDEMPTION, USER, [EMISSION], [REDEMPTION])).toBe('transfer');
  });

  it('neither set, no zero address -> transfer (defensive fallback)', () => {
    expect(classify(USER, '0x6666666666666666666666666666666666666a66', [EMISSION], [REDEMPTION])).toBe('transfer');
  });

  it('redemptions defaults to [] when omitted, making the redemption checks no-ops', () => {
    expect(classify(USER, EMISSION, [EMISSION])).toBe('redeem'); // emission set alone still works
    expect(classify(USER, REDEMPTION, [EMISSION])).toBe('transfer'); // no redemption set -> falls through
  });

  it('redemption set entries are lowercased before the membership check, like the emission set', () => {
    expect(classify(USER, REDEMPTION, [EMISSION], [REDEMPTION.toUpperCase()])).toBe('redeem');
  });
});

describe('classify — platform-wide address sets', () => {
  const USER = '0x5555555555555555555555555555555555555a55';
  const [PLATFORM_TREASURY] = PLATFORM_TREASURY_ADDRESSES;
  const [PLATFORM_REDEMPTION] = PLATFORM_REDEMPTION_ADDRESSES;

  it('a fully unattributed token still classifies a mint from the platform treasury as issue and a transfer to it as redeem', () => {
    expect(classify(PLATFORM_TREASURY, USER, [], [])).toBe('issue');
    expect(classify(USER, PLATFORM_TREASURY, [], [])).toBe('redeem');
  });

  it('a fully unattributed token still classifies a transfer to the platform redemption address as redeem', () => {
    expect(classify(USER, PLATFORM_REDEMPTION, [], [])).toBe('redeem');
  });

  it('platform sets are consulted in addition to a token\'s own sets, never instead', () => {
    const OWN_TREASURY = '0x9999999999999999999999999999999999999a99';
    expect(classify(OWN_TREASURY, USER, [OWN_TREASURY], [])).toBe('issue'); // own set, unaffected by this change
    expect(classify(PLATFORM_TREASURY, USER, [OWN_TREASURY], [])).toBe('issue'); // platform set, on top
  });

  it("Robinhood's mint/burn contract classifies like the platform treasury: out is issue, in is redeem", () => {
    const MINT_BURN_CONTRACT = '0x23e56dfe325da9de90f6e2b1e6f3f5cff76e34c8';
    expect(classify(MINT_BURN_CONTRACT, USER, [], [])).toBe('issue');
    expect(classify(USER, MINT_BURN_CONTRACT, [], [])).toBe('redeem');
  });

  it("Robinhood's SGOV replicator contract classifies like the platform treasury: out is issue, in is redeem", () => {
    const REPLICATOR = '0x13643b89b19245201b29d556edde5cf18f749c08';
    expect(classify(REPLICATOR, USER, [], [])).toBe('issue');
    expect(classify(USER, REPLICATOR, [], [])).toBe('redeem');
  });

  it('mint/burn precedence wins over platform sets: a mint to the platform treasury is still a mint', () => {
    expect(classify(ZERO, PLATFORM_TREASURY, [], [])).toBe('mint');
  });

  it('an address in neither a per-token set nor the platform sets falls through to transfer', () => {
    expect(classify(USER, '0x6666666666666666666666666666666666666a66', [], [])).toBe('transfer');
  });
});

describe('ingest (v2 — topic-filtered queries)', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('classifies mint, burn, issue, redeem via their respective topic-filtered queries', async () => {
    await seedToken(1, TOKEN_A);
    await seedCursor(100, hash('cursor100'));

    const tokenByAddr: TokenByAddr = new Map([[TOKEN_A, { id: 1, treasuries: [TREASURY] }]]);
    const anchor = { number: 105n, hash: hash('anchor105') };

    const mint = rawLog({ from: ZERO, to: RECIPIENT, tx: 'tx-mint', logIndex: 0n, value: 100n });
    const burn = rawLog({ from: SENDER, to: ZERO, tx: 'tx-burn', logIndex: 1n, value: 101n });
    const issue = rawLog({ from: TREASURY, to: RECIPIENT, tx: 'tx-issue', logIndex: 2n, value: 102n });
    const redeem = rawLog({ from: SENDER, to: TREASURY, tx: 'tx-redeem', logIndex: 3n, value: 103n });

    const client = mockClient({
      mints: (p) => {
        expect(p.address).toEqual([TOKEN_A]);
        return [mint];
      },
      burns: () => [burn],
      'from-treasury': (p) => {
        expect(p.topics[1]).toEqual(OPERATIONAL_TOPICS);
        return [issue];
      },
      'to-treasury': (p) => {
        expect(p.topics[2]).toEqual(OPERATIONAL_TOPICS);
        return [redeem];
      },
    });

    const result = await ingest(env.DB, client, tokenByAddr, anchor);
    expect(result).toEqual({ from: 101n, to: 105n, inserted: 4, chunks: 1 });

    const rows = (await env.DB.prepare('SELECT tx_hash, kind FROM events ORDER BY log_index').all()).results as any[];
    expect(rows.map((r) => r.kind)).toEqual(['mint', 'burn', 'issue', 'redeem']);
  });

  it('dedupes a log matched by two queries into one row', async () => {
    await seedToken(1, TOKEN_A);
    await seedCursor(150, hash('cursor150'));

    const tokenByAddr: TokenByAddr = new Map([[TOKEN_A, { id: 1, treasuries: [TREASURY] }]]);
    const anchor = { number: 155n, hash: hash('anchor155') };

    const mintToTreasury = rawLog({ from: ZERO, to: TREASURY, tx: 'tx-mint-to-treasury', logIndex: 0n, value: 55n });

    const client = mockClient({
      mints: () => [mintToTreasury],
      burns: () => [],
      'to-treasury': () => [mintToTreasury], // same (tx_hash, log_index) — double match
    });

    const result = await ingest(env.DB, client, tokenByAddr, anchor);
    expect(result).toEqual({ from: 151n, to: 155n, inserted: 1, chunks: 1 });

    const rows = (await env.DB.prepare('SELECT tx_hash, kind FROM events').all()).results as any[];
    expect(rows.length).toBe(1);
    expect(rows[0].kind).toBe('mint'); // precedence: mint checked before issue/redeem
  });

  it('a fetched log matching neither zero nor a treasury is still classified and persisted', async () => {
    await seedToken(1, TOKEN_A);
    await seedCursor(160, hash('cursor160'));

    const tokenByAddr: TokenByAddr = new Map([[TOKEN_A, { id: 1, treasuries: [TREASURY] }]]);
    const anchor = { number: 165n, hash: hash('anchor165') };

    // The mints query should only match from==0x0, but a loosely matched log must not be dropped silently.
    const wildOne = rawLog({ from: SENDER, to: OTHER, tx: 'tx-wild', logIndex: 0n, value: 7n });

    const client = mockClient({
      mints: () => [wildOne],
      burns: () => [],
      'from-treasury': () => [],
      'to-treasury': () => [],
    });

    const result = await ingest(env.DB, client, tokenByAddr, anchor);
    expect(result).toEqual({ from: 161n, to: 165n, inserted: 1, chunks: 1 });

    const rows = (await env.DB.prepare('SELECT tx_hash, kind FROM events').all()).results as any[];
    expect(rows.length).toBe(1);
    expect(rows[0].kind).toBe('transfer');
  });

  it('ignores a duplicate log (same tx_hash/log_index) on re-run', async () => {
    await seedToken(1, TOKEN_A);
    await seedCursor(200, hash('cursor200'));

    const tokenByAddr: TokenByAddr = new Map([[TOKEN_A, { id: 1, treasuries: [] }]]);
    const anchor = { number: 205n, hash: hash('anchor205') };

    const burn = rawLog({ from: SENDER, to: ZERO, tx: 'tx-dup-burn', logIndex: 0n, value: 42n, block: 202n });

    const client = mockClient({
      mints: () => [],
      burns: () => [burn],
    });

    const first = await ingest(env.DB, client, tokenByAddr, anchor);
    expect(first).toEqual({ from: 201n, to: 205n, inserted: 1, chunks: 1 });

    let count = (await env.DB.prepare('SELECT COUNT(*) as c FROM events').first()) as any;
    expect(count.c).toBe(1);

    // Simulate a re-run over the same range (e.g. an operator replay / retried tick).
    await env.DB.prepare('UPDATE cursors SET last_block = 200 WHERE id = 1').run();

    const second = await ingest(env.DB, client, tokenByAddr, anchor);
    expect(second).toEqual({ from: 201n, to: 205n, inserted: 0, chunks: 1 });

    count = (await env.DB.prepare('SELECT COUNT(*) as c FROM events').first()) as any;
    expect(count.c).toBe(1);
  });

  it('chunks by <=6000 blocks and advances the cursor to each chunk end (no treasuries: mints and burns only)', async () => {
    await seedToken(1, TOKEN_A);
    await seedCursor(1000, hash('cursor1000'));

    const tokenByAddr: TokenByAddr = new Map([[TOKEN_A, { id: 1, treasuries: [] }]]);
    const anchor = { number: 9500n, hash: hash('anchor9500') };

    const getLogsCalls: any[] = [];
    const getBlockCalls: string[] = [];

    const client = mockClient({
      mints: (p) => {
        getLogsCalls.push(p);
        return [];
      },
      burns: (p) => {
        getLogsCalls.push(p);
        return [];
      },
      getBlock: (blockHex) => {
        getBlockCalls.push(blockHex);
        return { hash: hash('block7000') };
      },
    });

    const result = await ingest(env.DB, client, tokenByAddr, anchor);
    expect(result).toEqual({ from: 1001n, to: 9500n, inserted: 0, chunks: 2 });

    // 2 chunks x 2 queries each (treasuries empty => from/to-treasury queries skipped)
    expect(getLogsCalls.length).toBe(4);
    expect(getLogsCalls[0].fromBlock).toBe(numberToHex(1001n));
    expect(getLogsCalls[0].toBlock).toBe(numberToHex(7000n)); // exactly 6000 blocks, not a block more
    expect(getLogsCalls[2].fromBlock).toBe(numberToHex(7001n));
    expect(getLogsCalls[2].toBlock).toBe(numberToHex(9500n));

    // Only the intermediate chunk boundary (7000) needs its hash fetched — the final
    // chunk ends exactly at anchor.number, whose hash is already known.
    expect(getBlockCalls).toEqual([numberToHex(7000n)]);

    const cursorRow = (await env.DB.prepare('SELECT last_block, last_block_hash FROM cursors WHERE id = 1').first()) as any;
    expect(cursorRow.last_block).toBe(9500);
    expect(cursorRow.last_block_hash).toBe(anchor.hash);
  });

  // Also the non-429 case: 'boom-transport-failure-9f3a' is a plain Error, so it stays on the quick
  // tier (<=2 retries, 3 attempts total).
  it('a query failing all retries stalls the chunk: cursor and events untouched, verbatim error', async () => {
    await seedToken(1, TOKEN_A);
    await seedCursor(300, hash('cursor300'));

    const tokenByAddr: TokenByAddr = new Map([[TOKEN_A, { id: 1, treasuries: [TREASURY] }]]);
    const anchor = { number: 305n, hash: hash('anchor305') };

    let mintsCalls = 0;
    let burnsCalls = 0;
    let fromTreasuryCalls = 0;
    let toTreasuryCalls = 0;

    const client = mockClient({
      mints: () => {
        mintsCalls += 1;
        return [rawLog({ from: ZERO, to: RECIPIENT, tx: 'tx-should-not-persist', logIndex: 0n, value: 1n })];
      },
      burns: () => {
        burnsCalls += 1;
        return [];
      },
      'from-treasury': () => {
        fromTreasuryCalls += 1;
        throw new Error('boom-transport-failure-9f3a');
      },
      'to-treasury': () => {
        toTreasuryCalls += 1;
        return [];
      },
    });

    const result = await ingest(env.DB, client, tokenByAddr, anchor);
    expect(result).toEqual({ stalled: 'boom-transport-failure-9f3a' });

    // mints and burns (queried before from-treasury) succeeded once each; from-treasury
    // retried to exhaustion; to-treasury (queried after) was never reached.
    expect(mintsCalls).toBe(1);
    expect(burnsCalls).toBe(1);
    expect(fromTreasuryCalls).toBe(3); // 1 initial attempt + 2 retries
    expect(toTreasuryCalls).toBe(0);

    const cursorRow = (await env.DB.prepare('SELECT last_block, last_block_hash FROM cursors WHERE id = 1').first()) as any;
    expect(cursorRow.last_block).toBe(300);
    expect(cursorRow.last_block_hash).toBe(hash('cursor300'));

    // The mints query's log must NOT have been written — a chunk stalls atomically.
    const count = (await env.DB.prepare('SELECT COUNT(*) as c FROM events').first()) as any;
    expect(count.c).toBe(0);
  }, 60_000);

  it('initializes the cursor at the anchor when none exists, with no RPC calls', async () => {
    const tokenByAddr: TokenByAddr = new Map();
    const anchor = { number: 500n, hash: hash('anchor500') };

    const client = mockClient({
      mints: () => {
        throw new Error('getLogs should not be called during initialization');
      },
      getBlock: () => {
        throw new Error('getBlock should not be called during initialization');
      },
    });

    const result = await ingest(env.DB, client, tokenByAddr, anchor);
    expect(result).toEqual({ stalled: 'initialized' });

    const cursorRow = (await env.DB.prepare('SELECT last_block, last_block_hash FROM cursors WHERE id = 1').first()) as any;
    expect(cursorRow.last_block).toBe(500);
    expect(cursorRow.last_block_hash).toBe(anchor.hash);

    const tickRows = (await env.DB.prepare('SELECT anchor_block, ok, note FROM ticks').all()).results as any[];
    expect(tickRows.length).toBe(1);
    expect(tickRows[0].anchor_block).toBe(500);
    expect(tickRows[0].ok).toBe(1);
    expect(tickRows[0].note.toLowerCase()).toContain('init');
  });

  describe('429-aware retry (production egress rate-limit fix)', () => {
    it('429 twice then 200 succeeds, spaced at the slow-tier 18s interval', async () => {
      await seedToken(1, TOKEN_A);
      await seedCursor(400, hash('cursor400'));

      const tokenByAddr: TokenByAddr = new Map([[TOKEN_A, { id: 1, treasuries: [] }]]);
      const anchor = { number: 405n, hash: hash('anchor405') };

      const mint = rawLog({ from: ZERO, to: RECIPIENT, tx: 'tx-429-recovers', logIndex: 0n, value: 9n });
      const sleeps: number[] = [];
      const sleepSpy = async (ms: number): Promise<void> => {
        sleeps.push(ms);
      };

      let mintsCalls = 0;
      const client = mockClient({
        mints: () => {
          mintsCalls += 1;
          if (mintsCalls <= 2) throw http429();
          return [mint];
        },
        burns: () => [],
      });

      const result = await ingest(env.DB, client, tokenByAddr, anchor, sleepSpy);
      expect(result).toEqual({ from: 401n, to: 405n, inserted: 1, chunks: 1 });
      expect(mintsCalls).toBe(3); // 2 failures + 1 success — no more than needed
      expect(sleeps).toEqual([18_000, 18_000]); // slow-tier spacing, not the quick tier's 400ms

      const rows = (await env.DB.prepare('SELECT kind FROM events').all()).results as any[];
      expect(rows.length).toBe(1);
      expect(rows[0].kind).toBe('mint');
    });

    it('a persistent 429 stalls with a message containing "429", never a TypeError', async () => {
      await seedToken(1, TOKEN_A);
      await seedCursor(410, hash('cursor410'));

      const tokenByAddr: TokenByAddr = new Map([[TOKEN_A, { id: 1, treasuries: [] }]]);
      const anchor = { number: 415n, hash: hash('anchor415') };

      let mintsCalls = 0;
      const client = mockClient({
        mints: () => {
          mintsCalls += 1;
          throw rpc429(); // the JSON-RPC-error-body shape — the other 429 signal, not just HttpRequestError
        },
        burns: () => [],
      });

      const result = await ingest(env.DB, client, tokenByAddr, anchor, noSleep);
      expect('stalled' in result).toBe(true);
      const stalled = (result as { stalled: string }).stalled;
      expect(stalled).toMatch(/429/);
      expect(mintsCalls).toBe(5); // 1 initial attempt + 4 slow-tier retries — never more

      const cursorRow = (await env.DB.prepare('SELECT last_block FROM cursors WHERE id = 1').first()) as any;
      expect(cursorRow.last_block).toBe(410); // untouched
      const count = (await env.DB.prepare('SELECT COUNT(*) as c FROM events').first()) as any;
      expect(count.c).toBe(0);
    });

    it('a wall-time budget of 0 stops retrying and stalls with the verbatim 429 error', async () => {
      await seedToken(1, TOKEN_A);
      await seedCursor(420, hash('cursor420'));

      const tokenByAddr: TokenByAddr = new Map([[TOKEN_A, { id: 1, treasuries: [] }]]);
      const anchor = { number: 425n, hash: hash('anchor425') };

      let mintsCalls = 0;
      const client = mockClient({
        mints: () => {
          mintsCalls += 1;
          throw http429();
        },
        burns: () => [],
      });

      // budgetMs=0: the deadline has passed when the first failure is caught, so no retry sleep happens.
      const result = await ingest(env.DB, client, tokenByAddr, anchor, noSleep, 0);
      expect(result).toEqual({ stalled: http429().message }); // verbatim — not a "budget exceeded" message
      expect(mintsCalls).toBe(1); // exactly the initial attempt — the guard pre-empted every retry
    });
  });
});

// writeChunk's cursor UPDATE is conditioned on `last_block = fromBlock - 1`, so a concurrent writer
// that already moved the cursor makes it a no-op. Tested directly and through ingest()'s loop.
describe('writeChunk — cursor conflict guard (concurrent writer protection)', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('cursor matches exactly (no concurrent writer): advances normally, conflict=false', async () => {
    await seedToken(1, TOKEN_A);
    await seedCursor(100, hash('cursor100'));
    const tokenByAddr: TokenByAddr = new Map([[TOKEN_A, { id: 1, treasuries: [] }]]);
    const mint = rawLog({ from: ZERO, to: RECIPIENT, tx: 'tx-ok', logIndex: 0n, value: 5n, block: 103n });

    const result = await writeChunk(env.DB, tokenByAddr, [mint], 101n, 105n, hash('anchor105'));
    expect(result).toEqual({ inserted: 1, conflict: false });

    const cursorRow = (await env.DB.prepare('SELECT last_block FROM cursors WHERE id = 1').first()) as any;
    expect(cursorRow.last_block).toBe(105);
  });

  it('a cursor that moved since the caller read it makes the UPDATE a no-op: conflict=true, events still insert, no regression', async () => {
    await seedToken(1, TOKEN_A);
    await seedCursor(100, hash('cursor100'));
    const tokenByAddr: TokenByAddr = new Map([[TOKEN_A, { id: 1, treasuries: [] }]]);
    const mint = rawLog({ from: ZERO, to: RECIPIENT, tx: 'tx-conflict', logIndex: 0n, value: 5n, block: 103n });

    // Simulate a concurrent writer (e.g. a relay POST /__ingest) advancing the cursor after this
    // caller read it as 100 but before this writeChunk call's own UPDATE executes.
    await env.DB.prepare('UPDATE cursors SET last_block = ?, last_block_hash = ?, updated_at = ? WHERE id = 1')
      .bind(150, hash('cursor150-concurrent'), new Date().toISOString())
      .run();

    // This caller still believes the cursor is 100 -> expects to advance from 101 to 105.
    const result = await writeChunk(env.DB, tokenByAddr, [mint], 101n, 105n, hash('anchor105'));
    expect(result).toEqual({ inserted: 1, conflict: true });
  });
});

// Fixed 2026-10-13: a Transfer-shaped log with empty data (`0x`, as an ERC-721 Transfer
// emits) used to reach `BigInt('0x')` and throw a bare SyntaxError. writeChunk only ever sees such a
// log from a tracked token, whose Transfer always carries a uint256: that is treated as a malformed
// tracked log and rejected loudly before any write (never skipped, which would silently drop a
// ledger event and still advance the cursor past it).
describe('writeChunk — empty Transfer data', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('a tracked-token log with data 0x is rejected with a descriptive error, nothing written, cursor untouched', async () => {
    await seedToken(1, TOKEN_A);
    await seedCursor(100, hash('cursor100'));
    const tokenByAddr: TokenByAddr = new Map([[TOKEN_A, { id: 1, treasuries: [] }]]);
    const good = rawLog({ from: ZERO, to: RECIPIENT, tx: 'tx-good', logIndex: 0n, value: 5n, block: 102n });
    const empty = { ...rawLog({ from: SENDER, to: RECIPIENT, tx: 'tx-empty', logIndex: 1n, value: 0n, block: 103n }), data: '0x' };

    await expect(writeChunk(env.DB, tokenByAddr, [good, empty], 101n, 105n, hash('anchor105'))).rejects.toThrow(/malformed Transfer log/);

    const count = (await env.DB.prepare('SELECT COUNT(*) as c FROM events').first()) as any;
    expect(count.c).toBe(0);
    const cursorRow = (await env.DB.prepare('SELECT last_block FROM cursors WHERE id = 1').first()) as any;
    expect(cursorRow.last_block).toBe(100);
  });

  it('a log with data 0x from an untracked address is skipped like any untracked log, never thrown on', async () => {
    await seedToken(1, TOKEN_A);
    await seedCursor(100, hash('cursor100'));
    const tokenByAddr: TokenByAddr = new Map([[TOKEN_A, { id: 1, treasuries: [] }]]);
    const good = rawLog({ from: ZERO, to: RECIPIENT, tx: 'tx-good', logIndex: 0n, value: 5n, block: 102n });
    const foreign = { ...rawLog({ from: ZERO, to: RECIPIENT, tx: 'tx-nft', logIndex: 1n, value: 0n, block: 103n }), address: OTHER, data: '0x' };

    const result = await writeChunk(env.DB, tokenByAddr, [foreign, good], 101n, 105n, hash('anchor105'));
    expect(result).toEqual({ inserted: 1, conflict: false });
  });
});

// A second writeChunk for the same (token_id, from_block) with a different toBlock (two callers
// from the same stale cursor) must widen the ingest_dirty marker's to_block, never discard it.
describe('writeChunk — ingest_dirty (token_id, from_block) conflict widens to_block', () => {
  beforeEach(async () => {
    await resetDb();
    await env.DB.exec('DELETE FROM ingest_dirty');
  });

  async function dirtyRow(tokenId: number, fromBlock: number): Promise<{ to_block: number } | null> {
    return (await env.DB
      .prepare('SELECT to_block FROM ingest_dirty WHERE token_id = ? AND from_block = ?')
      .bind(tokenId, fromBlock)
      .first()) as any;
  }

  it('a second write with a wider to_block for the same from_block widens the marker', async () => {
    await seedToken(1, TOKEN_A);
    const tokenByAddr: TokenByAddr = new Map([[TOKEN_A, { id: 1, treasuries: [] }]]);

    const firstMint = rawLog({ from: ZERO, to: RECIPIENT, tx: 'tx-first', logIndex: 0n, value: 1n, block: 101n });
    await writeChunk(env.DB, tokenByAddr, [firstMint], 100n, 200n, hash('a'));
    expect(await dirtyRow(1, 100)).toEqual({ to_block: 200 });

    const secondMint = rawLog({ from: ZERO, to: RECIPIENT, tx: 'tx-second', logIndex: 0n, value: 1n, block: 101n });
    await writeChunk(env.DB, tokenByAddr, [secondMint], 100n, 250n, hash('b'));
    expect(await dirtyRow(1, 100)).toEqual({ to_block: 250 }); // widened, not discarded
  });

  it('a second write with a narrower to_block does not shrink the marker', async () => {
    await seedToken(1, TOKEN_A);
    const tokenByAddr: TokenByAddr = new Map([[TOKEN_A, { id: 1, treasuries: [] }]]);

    const wideMint = rawLog({ from: ZERO, to: RECIPIENT, tx: 'tx-wide', logIndex: 0n, value: 1n, block: 101n });
    await writeChunk(env.DB, tokenByAddr, [wideMint], 100n, 250n, hash('a'));

    const narrowMint = rawLog({ from: ZERO, to: RECIPIENT, tx: 'tx-narrow', logIndex: 0n, value: 1n, block: 101n });
    await writeChunk(env.DB, tokenByAddr, [narrowMint], 100n, 200n, hash('b'));
    expect(await dirtyRow(1, 100)).toEqual({ to_block: 250 }); // stays at the widest ever seen
  });

  it('an identical replay is a no-op on the marker', async () => {
    await seedToken(1, TOKEN_A);
    const tokenByAddr: TokenByAddr = new Map([[TOKEN_A, { id: 1, treasuries: [] }]]);

    const mint = rawLog({ from: ZERO, to: RECIPIENT, tx: 'tx-replay', logIndex: 0n, value: 1n, block: 101n });
    await writeChunk(env.DB, tokenByAddr, [mint], 100n, 200n, hash('a'));
    await writeChunk(env.DB, tokenByAddr, [mint], 100n, 200n, hash('a'));

    const row = (await env.DB.prepare('SELECT COUNT(*) as n FROM ingest_dirty WHERE token_id = ? AND from_block = ?').bind(1, 100).first()) as any;
    expect(row.n).toBe(1); // still exactly one row — no duplicate
    expect(await dirtyRow(1, 100)).toEqual({ to_block: 200 });
  });
});

describe("writeChunk — cursor conflict guard, continued: ingest()'s own loop", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("a concurrent cursor advance mid-fetchChunk stalls with 'cursor conflict (concurrent writer)', cursor not regressed", async () => {
    await seedToken(1, TOKEN_A);
    await seedCursor(100, hash('cursor100'));

    const tokenByAddr: TokenByAddr = new Map([[TOKEN_A, { id: 1, treasuries: [] }]]);
    const anchor = { number: 105n, hash: hash('anchor105') };
    const mint = rawLog({ from: ZERO, to: RECIPIENT, tx: 'tx-race', logIndex: 0n, value: 1n, block: 103n });

    const client = mockClient({
      // Runs during ingest()'s fetchChunk: a concurrent /__ingest POST advances the cursor past the `cursor` local.
      mints: async () => {
        await env.DB.prepare('UPDATE cursors SET last_block = ?, last_block_hash = ?, updated_at = ? WHERE id = 1')
          .bind(999, hash('cursor999-concurrent'), new Date().toISOString())
          .run();
        return [mint];
      },
      burns: () => [],
    });

    const result = await ingest(env.DB, client, tokenByAddr, anchor);
    expect(result).toEqual({ stalled: 'cursor conflict (concurrent writer)' });

    const cursorRow = (await env.DB.prepare('SELECT last_block, last_block_hash FROM cursors WHERE id = 1').first()) as any;
    expect(cursorRow.last_block).toBe(999); // stayed at the concurrent writer's value, not regressed to 105
    expect(cursorRow.last_block_hash).toBe(hash('cursor999-concurrent'));

    // The mint event's INSERT still ran in writeChunk's same batch despite the conflict.
    const eventsCount = (await env.DB.prepare('SELECT COUNT(*) as c FROM events').first()) as any;
    expect(eventsCount.c).toBe(1);
  });
});
