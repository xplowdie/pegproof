import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { createPublicClient, custom, numberToHex } from 'viem';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';
import worker, { resolveChunkSize } from '../src/index.js';
import { REGISTRY, seedTokens, PLATFORM_TREASURY_ADDRESSES, PLATFORM_REDEMPTION_ADDRESSES } from '../src/registry.gen.js';
import { TRANSFER_TOPIC, MAX_CHUNK_BLOCKS, ingest, buildChunkQueries, type TokenByAddr } from '../src/ingest.js';
import type { Env } from '../src/env.js';

/**
 * The ingest relay endpoints (`GET /__ingest/next`, `POST /__ingest`). Same guard matrix as
 * fetch-trigger.test.ts (unset/wrong token and unmatched routes give a bare 404), then real behavior
 * against the real REGISTRY. ADBE (`emission: 'treasury'`) and ABCL (`emission: 'unknown'`) are the
 * two registry tokens tick.test.ts also scripts.
 */

const RH_RPC_URL = 'https://rpc.ingest-relay-test.invalid/';
const ALCHEMY_KEY = 'ingest-relay-test-key';
const ALCHEMY_URL = `https://robinhood-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY}`;
const ANCHOR_NUM = 2_000_100;
const TOKEN = 'ingest-relay-test-shared-secret';

const ADBE_ADDR = '0x232b8ed6377be97813853b0ac104c4cda8378d1b';
const ADBE_TREASURY = '0xcfaece2151502da2a21d47234ae1f08618a60a94';
const ABCL_ADDR = '0x3139d77ace0cbaa5bdfd38bd1f1911a794af0b0e';
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const RECIPIENT = '0x1111111111111111111111111111111111111a11';
const SENDER = '0x2222222222222222222222222222222222222a22';
const ZERO_TOPIC = '0x' + '0'.repeat(64);

function hash(seed: string): string {
  return '0x' + seed.padEnd(64, '0').slice(0, 64);
}
function addrTopic(addr: string): string {
  return '0x' + addr.slice(2).toLowerCase().padStart(64, '0');
}
function valueData(v: bigint): string {
  return '0x' + v.toString(16).padStart(64, '0');
}

/** A synthetic RawLog in the wire shape `/__ingest` expects (as test/ingest.test.ts's `rawLog()`). */
function rawLog(opts: { address: string; from: string; to: string; tx: string; logIndex: bigint; value: bigint; block: bigint }) {
  return {
    address: opts.address,
    blockHash: hash('block' + opts.block.toString()),
    blockNumber: numberToHex(opts.block),
    data: valueData(opts.value),
    logIndex: numberToHex(opts.logIndex),
    topics: [TRANSFER_TOPIC, addrTopic(opts.from), addrTopic(opts.to)],
    transactionHash: hash(opts.tx),
  };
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
  // events_buckets/public_token_summary reference tokens(id) and are filled by each tick's materializer pass.
  for (const table of [
    'events_buckets',
    'public_token_summary',
    'public_site_snapshot',
    'token_history_proof',
    'token_days',
    'public_token_series',
    'tokens',
    'cursors',
    'events',
    'ticks',
    'ingest_dirty',
    'dirty_watermarks',
    'discovery_candidates',
    'alerts_outbox',
  ]) {
    await env.DB.exec(`DELETE FROM ${table}`);
  }
}

async function seedCursor(lastBlock: number, lastBlockHash: string) {
  await env.DB.prepare('INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, ?, ?, ?)')
    .bind(lastBlock, lastBlockHash, new Date().toISOString())
    .run();
}

function testEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: env.DB,
    RH_RPC: RH_RPC_URL,
    ALCHEMY_KEY,
    ANCHOR_MODE: 'alchemy-finalized',
    TELEGRAM_BOT_TOKEN: undefined,
    TELEGRAM_CHAT_ID: undefined,
    DEBUG_TRIGGER_TOKEN: undefined,
    ...overrides,
  };
}

function fakeCtx(): ExecutionContext {
  return { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
}

/** Answers what `GET /__ingest/next`'s `resolveAnchors` needs (eth_getBlockByNumber for 'finalized');
 * `POST /__ingest` makes no RPC calls, so this is installed only for the GET tests. */
function answerRpc(body: { id: unknown; method: string; params: unknown[] }) {
  const { id, method, params } = body;
  if (method === 'eth_getBlockByNumber') {
    const tag = params[0];
    if (tag === 'finalized') {
      return { jsonrpc: '2.0', id, result: { number: '0x' + ANCHOR_NUM.toString(16), hash: hash('relay-finalized') } };
    }
    return { jsonrpc: '2.0', id, error: { code: -32000, message: `unexpected tag: ${JSON.stringify(params)}` } };
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `unmocked method in ingest-relay test: ${method}` } };
}

function installRpcMock(): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
    if (!url.startsWith(RH_RPC_URL) && !url.startsWith(ALCHEMY_URL)) return original(input as RequestInfo, init);
    const parsed = JSON.parse((init?.body as string) ?? '{}');
    const payload = Array.isArray(parsed) ? parsed.map(answerRpc) : answerRpc(parsed);
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

/** `POST /__ingest` must make zero RPC calls: installed in the POST tests so any fetch fails the test. */
function assertNoRpc(): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('handleIngestPost must make zero RPC calls');
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

/** Every call to `RH_RPC_URL` or `ALCHEMY_URL` throws synchronously, exercising resolveAnchors' failure path (attempt plus retry). */
function installFailingRpcMock(): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
    if (!url.startsWith(RH_RPC_URL) && !url.startsWith(ALCHEMY_URL)) return original(input as RequestInfo, init);
    throw new Error('simulated RPC transport failure');
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

function req(path: string, init: RequestInit = {}): Request {
  return new Request(`https://worker.test${path}`, init);
}
function withAuth(token: string): RequestInit {
  return { headers: { Authorization: `Bearer ${token}` } };
}

describe('ingest relay guard — GET /__ingest/next, POST /__ingest', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('unset DEBUG_TRIGGER_TOKEN -> 404 for both routes', async () => {
    const getResp = await worker.fetch(req('/__ingest/next', withAuth(TOKEN)), testEnv({ DEBUG_TRIGGER_TOKEN: undefined }), fakeCtx());
    expect(getResp.status).toBe(404);

    const postResp = await worker.fetch(
      req('/__ingest', { method: 'POST', ...withAuth(TOKEN), body: '{}' }),
      testEnv({ DEBUG_TRIGGER_TOKEN: undefined }),
      fakeCtx()
    );
    expect(postResp.status).toBe(404);
  });

  it('wrong token -> 404 for both routes', async () => {
    const getResp = await worker.fetch(req('/__ingest/next', withAuth('nope')), testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }), fakeCtx());
    expect(getResp.status).toBe(404);

    const postResp = await worker.fetch(
      req('/__ingest', { method: 'POST', ...withAuth('nope'), body: '{}' }),
      testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }),
      fakeCtx()
    );
    expect(postResp.status).toBe(404);
  });

  it('missing Authorization header -> 404 for both routes', async () => {
    const getResp = await worker.fetch(req('/__ingest/next'), testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }), fakeCtx());
    expect(getResp.status).toBe(404);

    const postResp = await worker.fetch(req('/__ingest', { method: 'POST', body: '{}' }), testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }), fakeCtx());
    expect(postResp.status).toBe(404);
  });

  it('wrong method for either route -> 404, even with a correct token', async () => {
    const postToNext = await worker.fetch(
      req('/__ingest/next', { method: 'POST', ...withAuth(TOKEN) }),
      testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }),
      fakeCtx()
    );
    expect(postToNext.status).toBe(404);

    const getToIngest = await worker.fetch(req('/__ingest', withAuth(TOKEN)), testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }), fakeCtx());
    expect(getToIngest.status).toBe(404);
  });
});

describe('resolveChunkSize (server-side half of the relay halving retry)', () => {
  it('null (no ?max_blocks) -> MAX_CHUNK_BLOCKS (the default, unaffected by this change)', () => {
    expect(resolveChunkSize(null)).toBe(MAX_CHUNK_BLOCKS);
  });

  it('a valid positive integer smaller than MAX_CHUNK_BLOCKS is honored', () => {
    expect(resolveChunkSize('3000')).toBe(3000n);
  });

  it('an integer larger than MAX_CHUNK_BLOCKS is clamped to it: this route only narrows', () => {
    expect(resolveChunkSize('999999')).toBe(MAX_CHUNK_BLOCKS);
  });

  it('exactly MAX_CHUNK_BLOCKS is honored unchanged (boundary)', () => {
    expect(resolveChunkSize(MAX_CHUNK_BLOCKS.toString())).toBe(MAX_CHUNK_BLOCKS);
  });

  it('zero falls back to the default rather than producing an empty range', () => {
    expect(resolveChunkSize('0')).toBe(MAX_CHUNK_BLOCKS);
  });

  it('a negative value falls back to the default', () => {
    expect(resolveChunkSize('-100')).toBe(MAX_CHUNK_BLOCKS);
  });

  it('a non-numeric value falls back to the default rather than 400ing', () => {
    expect(resolveChunkSize('not-a-number')).toBe(MAX_CHUNK_BLOCKS);
  });

  it('a decimal/float-shaped string falls back to the default (BigInt(...) itself throws on it)', () => {
    expect(resolveChunkSize('3000.5')).toBe(MAX_CHUNK_BLOCKS);
  });

  it('exactly 1 is honored (the smallest valid positive chunk size)', () => {
    expect(resolveChunkSize('1')).toBe(1n);
  });
});

describe('GET /__ingest/next', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('no cursors row -> {noCursor: true}', async () => {
    const uninstall = installRpcMock();
    try {
      await seedTokens(env.DB);
      const response = await worker.fetch(req('/__ingest/next', withAuth(TOKEN)), testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }), fakeCtx());
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ noCursor: true });
    } finally {
      uninstall();
    }
  });

  it('cursor == anchor -> {upToDate: true, cursor}', async () => {
    const uninstall = installRpcMock();
    try {
      await seedTokens(env.DB);
      await seedCursor(ANCHOR_NUM, hash('cursor-at-anchor'));
      const response = await worker.fetch(req('/__ingest/next', withAuth(TOKEN)), testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }), fakeCtx());
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ upToDate: true, cursor: ANCHOR_NUM });
    } finally {
      uninstall();
    }
  });

  it('a cursor behind the anchor gives the next chunk range, with addresses and queries from the real REGISTRY', async () => {
    const uninstall = installRpcMock();
    try {
      await seedTokens(env.DB);
      const cursorSeed = 1_000_000;
      await seedCursor(cursorSeed, hash('cursor-behind'));

      const response = await worker.fetch(req('/__ingest/next', withAuth(TOKEN)), testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }), fakeCtx());
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        upToDate: boolean;
        fromBlock: string;
        toBlock: string;
        anchor: { number: string; hash: string };
        addresses: string[];
        queries: Array<Array<string | string[] | null>>;
        discoveryQuery: { topics: Array<string | string[]> } | null;
      };

      const expectedFrom = BigInt(cursorSeed) + 1n;
      const expectedTo = expectedFrom + MAX_CHUNK_BLOCKS - 1n; // far below ANCHOR_NUM: the 6000-cap applies, not the anchor cap

      expect(body.upToDate).toBe(false);
      expect(body.fromBlock).toBe(expectedFrom.toString());
      expect(body.toBlock).toBe(expectedTo.toString());
      expect(body.anchor).toEqual({ number: String(ANCHOR_NUM), hash: hash('relay-finalized') });

      expect(body.addresses.length).toBe(REGISTRY.length);
      expect(body.addresses).toContain(ADBE_ADDR);
      expect(body.addresses).toContain(ABCL_ADDR);

      // Every unique emission or redemption address across the real REGISTRY, addr-topic-encoded,
      // then the platform-wide sets, in the order buildChunkQueries derives them.
      const expectedTreasurySet = new Set<string>();
      for (const entry of REGISTRY) {
        for (const t of entry.treasuries) expectedTreasurySet.add(t.toLowerCase());
        for (const r of entry.redemptions ?? []) expectedTreasurySet.add(r.toLowerCase());
      }
      for (const a of [...PLATFORM_TREASURY_ADDRESSES, ...PLATFORM_REDEMPTION_ADDRESSES]) expectedTreasurySet.add(a.toLowerCase());
      const expectedTreasuryTopics = Array.from(expectedTreasurySet).map(addrTopic);
      expect(expectedTreasuryTopics.length).toBeGreaterThan(0); // sanity: the real registry does have treasury tokens

      expect(body.queries).toEqual([
        [TRANSFER_TOPIC, ZERO_TOPIC],
        [TRANSFER_TOPIC, null, ZERO_TOPIC],
        [TRANSFER_TOPIC, expectedTreasuryTopics],
        [TRANSFER_TOPIC, null, expectedTreasuryTopics],
      ]);

      // A fifth, address-unscoped query: mints (from=zero) to any known treasury address (registry growth discovery).
      expect(body.discoveryQuery).toEqual({ topics: [TRANSFER_TOPIC, ZERO_TOPIC, expectedTreasuryTopics] });
    } finally {
      uninstall();
    }
  }, 60_000);

  it('?max_blocks=N smaller than the default is honored through the real route', async () => {
    const uninstall = installRpcMock();
    try {
      await seedTokens(env.DB);
      const cursorSeed = 1_000_000;
      await seedCursor(cursorSeed, hash('cursor-behind-max-blocks'));

      const response = await worker.fetch(
        req('/__ingest/next?max_blocks=3000', withAuth(TOKEN)),
        testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }),
        fakeCtx()
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as { upToDate: boolean; fromBlock: string; toBlock: string };

      const expectedFrom = BigInt(cursorSeed) + 1n;
      const expectedTo = expectedFrom + 3000n - 1n; // honored, not the 6000-default

      expect(body.upToDate).toBe(false);
      expect(body.fromBlock).toBe(expectedFrom.toString());
      expect(body.toBlock).toBe(expectedTo.toString());
    } finally {
      uninstall();
    }
  }, 60_000);

  it('?max_blocks=N larger than MAX_CHUNK_BLOCKS is clamped', async () => {
    const uninstall = installRpcMock();
    try {
      await seedTokens(env.DB);
      const cursorSeed = 1_000_000;
      await seedCursor(cursorSeed, hash('cursor-behind-max-blocks-clamped'));

      const response = await worker.fetch(
        req('/__ingest/next?max_blocks=999999', withAuth(TOKEN)),
        testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }),
        fakeCtx()
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as { upToDate: boolean; fromBlock: string; toBlock: string };

      const expectedFrom = BigInt(cursorSeed) + 1n;
      const expectedTo = expectedFrom + MAX_CHUNK_BLOCKS - 1n; // clamped to the default, not 999999

      expect(body.toBlock).toBe(expectedTo.toString());
    } finally {
      uninstall();
    }
  }, 60_000);

  it('?max_blocks=not-a-number falls back to the default rather than 400ing', async () => {
    const uninstall = installRpcMock();
    try {
      await seedTokens(env.DB);
      const cursorSeed = 1_000_000;
      await seedCursor(cursorSeed, hash('cursor-behind-max-blocks-malformed'));

      const response = await worker.fetch(
        req('/__ingest/next?max_blocks=not-a-number', withAuth(TOKEN)),
        testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }),
        fakeCtx()
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as { upToDate: boolean; fromBlock: string; toBlock: string };

      const expectedFrom = BigInt(cursorSeed) + 1n;
      const expectedTo = expectedFrom + MAX_CHUNK_BLOCKS - 1n;

      expect(body.toBlock).toBe(expectedTo.toString());
    } finally {
      uninstall();
    }
  }, 60_000);

  it('a resolveAnchors failure is reported as a 503 with an error message, never thrown', async () => {
    const uninstall = installFailingRpcMock();
    try {
      await seedTokens(env.DB);
      await seedCursor(1_000_000, hash('cursor-behind'));
      const response = await worker.fetch(req('/__ingest/next', withAuth(TOKEN)), testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }), fakeCtx());
      expect(response.status).toBe(503);
      const body = (await response.json()) as { error: string };
      expect(typeof body.error).toBe('string');
      expect(body.error).toMatch(/simulated RPC transport failure/);
    } finally {
      uninstall();
    }
  }, 60_000);

  // The cursor SELECT and buildTokenByAddr (which writes to D1 via seedTokens) are guarded like resolveAnchors: 503, not a raw throw.
  it('a D1 failure on the cursor SELECT is reported as 503 with an error message, never thrown', async () => {
    const uninstallRpc = installRpcMock(); // resolveAnchors must succeed so the D1 layer is what fails
    const originalPrepare = env.DB.prepare.bind(env.DB);
    (env.DB as any).prepare = (sql: string) => {
      if (sql.includes('FROM cursors')) {
        throw new Error('simulated D1 disconnect (cursor SELECT)');
      }
      return originalPrepare(sql);
    };
    try {
      const response = await worker.fetch(req('/__ingest/next', withAuth(TOKEN)), testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }), fakeCtx());
      expect(response.status).toBe(503);
      const body = (await response.json()) as { error: string };
      expect(body.error).toMatch(/simulated D1 disconnect \(cursor SELECT\)/);
    } finally {
      (env.DB as any).prepare = originalPrepare;
      uninstallRpc();
    }
  }, 60_000);

  it('a D1 failure inside buildTokenByAddr is reported as 503 with an error message, never thrown', async () => {
    const uninstallRpc = installRpcMock();
    await seedCursor(1_000_000, hash('cursor-behind-for-d1-fail')); // below ANCHOR_NUM, so the flow reaches buildTokenByAddr
    const originalBatch = env.DB.batch.bind(env.DB);
    (env.DB as any).batch = async () => {
      throw new Error('simulated D1 disconnect (seedTokens batch)');
    };
    try {
      const response = await worker.fetch(req('/__ingest/next', withAuth(TOKEN)), testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }), fakeCtx());
      expect(response.status).toBe(503);
      const body = (await response.json()) as { error: string };
      expect(body.error).toMatch(/simulated D1 disconnect \(seedTokens batch\)/);
    } finally {
      (env.DB as any).batch = originalBatch;
      uninstallRpc();
    }
  }, 60_000);
});

describe('POST /__ingest', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('happy path: valid logs across two tokens insert with the right kind, the cursor advances, no RPC calls', async () => {
    const uninstall = assertNoRpc();
    try {
      await seedTokens(env.DB);
      const cursorSeed = 500;
      await seedCursor(cursorSeed, hash('cursor500'));

      const fromBlock = cursorSeed + 1;
      const toBlock = cursorSeed + 3;
      const toBlockHash = hash('toblock503');

      const issue = rawLog({ address: ADBE_ADDR, from: ADBE_TREASURY, to: RECIPIENT, tx: 'tx-issue', logIndex: 0n, value: 7n, block: BigInt(fromBlock) });
      const transfer = rawLog({ address: ABCL_ADDR, from: SENDER, to: RECIPIENT, tx: 'tx-transfer', logIndex: 0n, value: 9n, block: BigInt(toBlock) });

      const response = await worker.fetch(
        req('/__ingest', {
          method: 'POST',
          ...withAuth(TOKEN),
          body: JSON.stringify({ fromBlock: String(fromBlock), toBlock: String(toBlock), toBlockHash, logs: [issue, transfer] }),
        }),
        testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }),
        fakeCtx()
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ inserted: 2, cursor: String(toBlock) });

      const rows = (await env.DB.prepare('SELECT tx_hash, kind FROM events ORDER BY tx_hash').all()).results as any[];
      expect(rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ tx_hash: hash('tx-issue'), kind: 'issue' }),
          expect.objectContaining({ tx_hash: hash('tx-transfer'), kind: 'transfer' }),
        ])
      );

      const cursorRow = (await env.DB.prepare('SELECT last_block, last_block_hash FROM cursors WHERE id = 1').first()) as any;
      expect(cursorRow.last_block).toBe(toBlock);
      expect(cursorRow.last_block_hash).toBe(toBlockHash);
    } finally {
      uninstall();
    }
  }, 60_000);

  it('fromBlock != cursor+1 -> 409 stale, nothing written', async () => {
    const uninstall = assertNoRpc();
    try {
      await seedTokens(env.DB);
      await seedCursor(1000, hash('cursor1000'));

      const log = rawLog({ address: ADBE_ADDR, from: ADBE_TREASURY, to: RECIPIENT, tx: 'tx-stale', logIndex: 0n, value: 1n, block: 1005n });
      const response = await worker.fetch(
        req('/__ingest', {
          method: 'POST',
          ...withAuth(TOKEN),
          body: JSON.stringify({ fromBlock: '1005', toBlock: '1005', toBlockHash: hash('tb'), logs: [log] }),
        }),
        testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }),
        fakeCtx()
      );

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ stale: true, cursor: 1000 });

      const count = (await env.DB.prepare('SELECT COUNT(*) as c FROM events').first()) as any;
      expect(count.c).toBe(0);
      const cursorRow = (await env.DB.prepare('SELECT last_block FROM cursors WHERE id = 1').first()) as any;
      expect(cursorRow.last_block).toBe(1000); // untouched
    } finally {
      uninstall();
    }
  }, 60_000);

  it('a log outside [fromBlock, toBlock] -> 4xx, nothing written', async () => {
    const uninstall = assertNoRpc();
    try {
      await seedTokens(env.DB);
      await seedCursor(2000, hash('cursor2000'));

      // block 2010 is outside the [2001, 2003] chunk range this POST declares.
      const log = rawLog({ address: ADBE_ADDR, from: ADBE_TREASURY, to: RECIPIENT, tx: 'tx-out-of-range', logIndex: 0n, value: 1n, block: 2010n });
      const response = await worker.fetch(
        req('/__ingest', {
          method: 'POST',
          ...withAuth(TOKEN),
          body: JSON.stringify({ fromBlock: '2001', toBlock: '2003', toBlockHash: hash('tb'), logs: [log] }),
        }),
        testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }),
        fakeCtx()
      );

      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(response.status).toBeLessThan(500);
      const body = (await response.json()) as { error: string };
      expect(typeof body.error).toBe('string');

      const count = (await env.DB.prepare('SELECT COUNT(*) as c FROM events').first()) as any;
      expect(count.c).toBe(0);
      const cursorRow = (await env.DB.prepare('SELECT last_block FROM cursors WHERE id = 1').first()) as any;
      expect(cursorRow.last_block).toBe(2000); // untouched
    } finally {
      uninstall();
    }
  }, 60_000);

  it('a log missing a required RawLog field -> 4xx, nothing written', async () => {
    const uninstall = assertNoRpc();
    try {
      await seedTokens(env.DB);
      await seedCursor(3000, hash('cursor3000'));

      const good = rawLog({ address: ADBE_ADDR, from: ADBE_TREASURY, to: RECIPIENT, tx: 'tx-good', logIndex: 0n, value: 1n, block: 3001n });
      const malformed = { ...good, data: undefined }; // drop a required field

      const response = await worker.fetch(
        req('/__ingest', {
          method: 'POST',
          ...withAuth(TOKEN),
          body: JSON.stringify({ fromBlock: '3001', toBlock: '3001', toBlockHash: hash('tb'), logs: [malformed] }),
        }),
        testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }),
        fakeCtx()
      );

      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(response.status).toBeLessThan(500);
      const count = (await env.DB.prepare('SELECT COUNT(*) as c FROM events').first()) as any;
      expect(count.c).toBe(0);
      const cursorRow = (await env.DB.prepare('SELECT last_block FROM cursors WHERE id = 1').first()) as any;
      expect(cursorRow.last_block).toBe(3000); // untouched
    } finally {
      uninstall();
    }
  }, 60_000);

  it('chunk larger than MAX_CHUNK_BLOCKS -> 4xx, nothing written', async () => {
    const uninstall = assertNoRpc();
    try {
      await seedTokens(env.DB);
      await seedCursor(4000, hash('cursor4000'));

      const toBlock = 4001 + Number(MAX_CHUNK_BLOCKS); // one block over the cap
      const response = await worker.fetch(
        req('/__ingest', {
          method: 'POST',
          ...withAuth(TOKEN),
          body: JSON.stringify({ fromBlock: '4001', toBlock: String(toBlock), toBlockHash: hash('tb'), logs: [] }),
        }),
        testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }),
        fakeCtx()
      );

      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(response.status).toBeLessThan(500);
      const cursorRow = (await env.DB.prepare('SELECT last_block FROM cursors WHERE id = 1').first()) as any;
      expect(cursorRow.last_block).toBe(4000); // untouched
    } finally {
      uninstall();
    }
  }, 60_000);

  it('no cursors row yet gives 409 stale', async () => {
    const uninstall = assertNoRpc();
    try {
      await seedTokens(env.DB);
      const response = await worker.fetch(
        req('/__ingest', {
          method: 'POST',
          ...withAuth(TOKEN),
          body: JSON.stringify({ fromBlock: '1', toBlock: '1', toBlockHash: hash('tb'), logs: [] }),
        }),
        testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }),
        fakeCtx()
      );
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ stale: true, cursor: null });
    } finally {
      uninstall();
    }
  }, 60_000);

  // Content-invalid log fields (non-hex `data`/`logIndex`, fewer than 3 topics) must give a clean 4xx, not an uncaught throw.
  it('a log with non-hex data -> 400 with an error body, never a raw throw, nothing written', async () => {
    const uninstall = assertNoRpc();
    try {
      await seedTokens(env.DB);
      await seedCursor(5000, hash('cursor5000'));

      const good = rawLog({ address: ADBE_ADDR, from: ADBE_TREASURY, to: RECIPIENT, tx: 'tx-bad-data', logIndex: 0n, value: 1n, block: 5001n });
      const malformed = { ...good, data: 'not-hex' };

      const response = await worker.fetch(
        req('/__ingest', {
          method: 'POST',
          ...withAuth(TOKEN),
          body: JSON.stringify({ fromBlock: '5001', toBlock: '5001', toBlockHash: hash('tb'), logs: [malformed] }),
        }),
        testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }),
        fakeCtx()
      );

      expect(response.status).toBe(400);
      expect(response.headers.get('Content-Type')).toBe('application/json');
      const body = (await response.json()) as { error: string };
      expect(typeof body.error).toBe('string');

      const count = (await env.DB.prepare('SELECT COUNT(*) as c FROM events').first()) as any;
      expect(count.c).toBe(0);
      const cursorRow = (await env.DB.prepare('SELECT last_block FROM cursors WHERE id = 1').first()) as any;
      expect(cursorRow.last_block).toBe(5000); // untouched
    } finally {
      uninstall();
    }
  }, 60_000);

  it('a log with non-hex logIndex -> 400, nothing written', async () => {
    const uninstall = assertNoRpc();
    try {
      await seedTokens(env.DB);
      await seedCursor(5100, hash('cursor5100'));

      const good = rawLog({ address: ADBE_ADDR, from: ADBE_TREASURY, to: RECIPIENT, tx: 'tx-bad-logindex', logIndex: 0n, value: 1n, block: 5101n });
      const malformed = { ...good, logIndex: 'not-a-number' };

      const response = await worker.fetch(
        req('/__ingest', {
          method: 'POST',
          ...withAuth(TOKEN),
          body: JSON.stringify({ fromBlock: '5101', toBlock: '5101', toBlockHash: hash('tb'), logs: [malformed] }),
        }),
        testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }),
        fakeCtx()
      );

      expect(response.status).toBe(400);
      const count = (await env.DB.prepare('SELECT COUNT(*) as c FROM events').first()) as any;
      expect(count.c).toBe(0);
    } finally {
      uninstall();
    }
  }, 60_000);

  it('a log with fewer than 3 topics gives 400, nothing written', async () => {
    const uninstall = assertNoRpc();
    try {
      await seedTokens(env.DB);
      await seedCursor(5200, hash('cursor5200'));

      const good = rawLog({ address: ADBE_ADDR, from: ADBE_TREASURY, to: RECIPIENT, tx: 'tx-short-topics', logIndex: 0n, value: 1n, block: 5201n });
      const malformed = { ...good, topics: good.topics.slice(0, 2) };

      const response = await worker.fetch(
        req('/__ingest', {
          method: 'POST',
          ...withAuth(TOKEN),
          body: JSON.stringify({ fromBlock: '5201', toBlock: '5201', toBlockHash: hash('tb'), logs: [malformed] }),
        }),
        testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }),
        fakeCtx()
      );

      expect(response.status).toBe(400);
      const count = (await env.DB.prepare('SELECT COUNT(*) as c FROM events').first()) as any;
      expect(count.c).toBe(0);
    } finally {
      uninstall();
    }
  }, 60_000);

  // Only the block range is otherwise capped, so a huge logs array in a valid range must still be rejected.
  it('logs array longer than the defensive cap -> 400, nothing written', async () => {
    const uninstall = assertNoRpc();
    try {
      await seedTokens(env.DB);
      await seedCursor(5300, hash('cursor5300'));

      // The cap counts tracked-token logs (foreign discovery logs have their own, truncating cap) and
      // runs before per-entry validation.
      const tooManyLogs = Array.from({ length: 5001 }, (_, i) =>
        rawLog({ address: ADBE_ADDR, from: SENDER, to: RECIPIENT, tx: `tx-cap-${i}`, logIndex: BigInt(i), value: 1n, block: 5301n })
      );
      const response = await worker.fetch(
        req('/__ingest', {
          method: 'POST',
          ...withAuth(TOKEN),
          body: JSON.stringify({ fromBlock: '5301', toBlock: '5301', toBlockHash: hash('tb'), logs: tooManyLogs }),
        }),
        testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }),
        fakeCtx()
      );

      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toMatch(/too many logs/);
      const cursorRow = (await env.DB.prepare('SELECT last_block FROM cursors WHERE id = 1').first()) as any;
      expect(cursorRow.last_block).toBe(5300); // untouched
    } finally {
      uninstall();
    }
  }, 60_000);

  // A concurrent writer (the scheduled tick's ingest()) advances the cursor between the handler's read
  // and its writeChunk. Simulated by hooking env.DB.batch: the first batch is seedTokens' insert, which
  // runs before writeChunk's, so advancing the cursor there lands in exactly that window.
  it("a cursor that moved between this handler's read and its writeChunk call -> 409 stale (re-read cursor), cursor not regressed", async () => {
    await seedTokens(env.DB);
    await seedCursor(6000, hash('cursor6000'));

    const originalBatch = env.DB.batch.bind(env.DB);
    let injected = false;
    (env.DB as any).batch = async (statements: any[]) => {
      if (!injected) {
        injected = true;
        await env.DB.prepare('UPDATE cursors SET last_block = ?, last_block_hash = ?, updated_at = ? WHERE id = 1')
          .bind(6500, hash('cursor6500-concurrent'), new Date().toISOString())
          .run();
      }
      return originalBatch(statements);
    };

    try {
      const log = rawLog({ address: ADBE_ADDR, from: ADBE_TREASURY, to: RECIPIENT, tx: 'tx-post-conflict', logIndex: 0n, value: 1n, block: 6001n });
      const response = await worker.fetch(
        req('/__ingest', {
          method: 'POST',
          ...withAuth(TOKEN),
          body: JSON.stringify({ fromBlock: '6001', toBlock: '6001', toBlockHash: hash('tb'), logs: [log] }),
        }),
        testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }),
        fakeCtx()
      );

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ stale: true, cursor: 6500 });

      const cursorRow = (await env.DB.prepare('SELECT last_block, last_block_hash FROM cursors WHERE id = 1').first()) as any;
      expect(cursorRow.last_block).toBe(6500); // NOT regressed to 6001
      expect(cursorRow.last_block_hash).toBe(hash('cursor6500-concurrent'));
    } finally {
      (env.DB as any).batch = originalBatch;
    }
  }, 60_000);
});

/**
 * Registry growth discovery: `recordDiscoveryCandidates` through the real `POST /__ingest`.
 * `CANDIDATE_ADDR` is a synthetic address not in the REGISTRY (a token contract not yet tracked).
 */
describe('POST /__ingest — discovery candidates', () => {
  const CANDIDATE_ADDR = '0x9999999999999999999999999999999999999a99';
  const OTHER_CANDIDATE_ADDR = '0x8888888888888888888888888888888888888a88';

  beforeEach(async () => {
    await resetDb();
  });

  async function discoveryRow(address: string) {
    return (await env.DB.prepare('SELECT * FROM discovery_candidates WHERE address = ?').bind(address).first()) as any;
  }
  async function reviewAlerts() {
    return ((await env.DB.prepare("SELECT * FROM alerts_outbox WHERE alert_type = 'discovery_candidate'").all()).results ?? []) as any[];
  }

  it('a mint to an unknown address creates one discovery_candidates row and queues exactly one review alert', async () => {
    const uninstall = assertNoRpc();
    try {
      await seedTokens(env.DB);
      await seedCursor(7000, hash('cursor7000'));

      const mint = rawLog({ address: CANDIDATE_ADDR, from: ZERO_ADDR, to: ADBE_TREASURY, tx: 'tx-discover-1', logIndex: 0n, value: 5n, block: 7001n });
      const response = await worker.fetch(
        req('/__ingest', {
          method: 'POST',
          ...withAuth(TOKEN),
          body: JSON.stringify({ fromBlock: '7001', toBlock: '7001', toBlockHash: hash('tb'), logs: [mint] }),
        }),
        testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }),
        fakeCtx()
      );
      expect(response.status).toBe(200);

      const row = await discoveryRow(CANDIDATE_ADDR);
      expect(row).toBeTruthy();
      expect(row.first_block).toBe(7001);
      expect(row.last_block).toBe(7001);
      expect(row.mint_count).toBe(1);
      expect(typeof row.first_seen_at).toBe('string');

      const alerts = await reviewAlerts();
      expect(alerts).toHaveLength(1);
      expect(alerts[0].severity).toBe('review');
      expect(alerts[0].token_id).toBeNull();
      expect(alerts[0].message).toMatch(new RegExp(CANDIDATE_ADDR));
      expect(alerts[0].message).toMatch(/registry review needed, not a public anomaly/);

      // Never treated as a normal registry event — writeChunk's own defensive skip still applies.
      const eventCount = (await env.DB.prepare('SELECT COUNT(*) as c FROM events').first()) as any;
      expect(eventCount.c).toBe(0);
    } finally {
      uninstall();
    }
  }, 60_000);

  it('a second POST for the same unknown address widens last_block and accumulates mint_count but queues no second alert', async () => {
    const uninstall = assertNoRpc();
    try {
      await seedTokens(env.DB);
      await seedCursor(7100, hash('cursor7100'));

      const first = rawLog({ address: CANDIDATE_ADDR, from: ZERO_ADDR, to: ADBE_TREASURY, tx: 'tx-discover-2a', logIndex: 0n, value: 5n, block: 7101n });
      await worker.fetch(
        req('/__ingest', {
          method: 'POST',
          ...withAuth(TOKEN),
          body: JSON.stringify({ fromBlock: '7101', toBlock: '7101', toBlockHash: hash('tb1'), logs: [first] }),
        }),
        testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }),
        fakeCtx()
      );

      const second = rawLog({ address: CANDIDATE_ADDR, from: ZERO_ADDR, to: ADBE_TREASURY, tx: 'tx-discover-2b', logIndex: 0n, value: 5n, block: 7102n });
      const response2 = await worker.fetch(
        req('/__ingest', {
          method: 'POST',
          ...withAuth(TOKEN),
          body: JSON.stringify({ fromBlock: '7102', toBlock: '7102', toBlockHash: hash('tb2'), logs: [second] }),
        }),
        testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }),
        fakeCtx()
      );
      expect(response2.status).toBe(200);

      const row = await discoveryRow(CANDIDATE_ADDR);
      expect(row.first_block).toBe(7101); // MIN preserved
      expect(row.last_block).toBe(7102); // MAX widened
      expect(row.mint_count).toBe(2); // accumulated across both POSTs

      const alerts = await reviewAlerts();
      expect(alerts).toHaveLength(1); // still exactly one — one alert per address
    } finally {
      uninstall();
    }
  }, 60_000);

  it('several mints to the same unknown address in one POST aggregate into one row and one alert', async () => {
    const uninstall = assertNoRpc();
    try {
      await seedTokens(env.DB);
      await seedCursor(7200, hash('cursor7200'));

      const logs = [0n, 1n, 2n].map((i) =>
        rawLog({ address: CANDIDATE_ADDR, from: ZERO_ADDR, to: ADBE_TREASURY, tx: `tx-discover-batch-${i}`, logIndex: i, value: 1n, block: 7201n + i })
      );
      const response = await worker.fetch(
        req('/__ingest', {
          method: 'POST',
          ...withAuth(TOKEN),
          body: JSON.stringify({ fromBlock: '7201', toBlock: '7203', toBlockHash: hash('tb'), logs }),
        }),
        testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }),
        fakeCtx()
      );
      expect(response.status).toBe(200);

      const row = await discoveryRow(CANDIDATE_ADDR);
      expect(row.first_block).toBe(7201);
      expect(row.last_block).toBe(7203);
      expect(row.mint_count).toBe(3);

      const alerts = await reviewAlerts();
      expect(alerts).toHaveLength(1);
    } finally {
      uninstall();
    }
  }, 60_000);

  it('a non-mint log to an unknown address is not recorded as a discovery candidate', async () => {
    const uninstall = assertNoRpc();
    try {
      await seedTokens(env.DB);
      await seedCursor(7300, hash('cursor7300'));

      const notAMint = rawLog({ address: CANDIDATE_ADDR, from: SENDER, to: RECIPIENT, tx: 'tx-not-a-mint', logIndex: 0n, value: 5n, block: 7301n });
      const response = await worker.fetch(
        req('/__ingest', {
          method: 'POST',
          ...withAuth(TOKEN),
          body: JSON.stringify({ fromBlock: '7301', toBlock: '7301', toBlockHash: hash('tb'), logs: [notAMint] }),
        }),
        testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }),
        fakeCtx()
      );
      expect(response.status).toBe(200);

      expect(await discoveryRow(CANDIDATE_ADDR)).toBeFalsy();
      expect(await reviewAlerts()).toHaveLength(0);
    } finally {
      uninstall();
    }
  }, 60_000);

  it('a mint on a known registry address is never recorded as a discovery candidate', async () => {
    const uninstall = assertNoRpc();
    try {
      await seedTokens(env.DB);
      await seedCursor(7400, hash('cursor7400'));

      const knownMint = rawLog({ address: ADBE_ADDR, from: ZERO_ADDR, to: ADBE_TREASURY, tx: 'tx-known-mint', logIndex: 0n, value: 5n, block: 7401n });
      const response = await worker.fetch(
        req('/__ingest', {
          method: 'POST',
          ...withAuth(TOKEN),
          body: JSON.stringify({ fromBlock: '7401', toBlock: '7401', toBlockHash: hash('tb'), logs: [knownMint] }),
        }),
        testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }),
        fakeCtx()
      );
      expect(response.status).toBe(200);

      expect(await discoveryRow(ADBE_ADDR)).toBeFalsy();
      expect(await reviewAlerts()).toHaveLength(0);
      const eventCount = (await env.DB.prepare('SELECT COUNT(*) as c FROM events').first()) as any;
      expect(eventCount.c).toBe(1); // handled normally via writeChunk instead
    } finally {
      uninstall();
    }
  }, 60_000);

  it('two different unknown addresses in one POST each get a row and an alert', async () => {
    const uninstall = assertNoRpc();
    try {
      await seedTokens(env.DB);
      await seedCursor(7500, hash('cursor7500'));

      const mintA = rawLog({ address: CANDIDATE_ADDR, from: ZERO_ADDR, to: ADBE_TREASURY, tx: 'tx-two-a', logIndex: 0n, value: 1n, block: 7501n });
      const mintB = rawLog({ address: OTHER_CANDIDATE_ADDR, from: ZERO_ADDR, to: ADBE_TREASURY, tx: 'tx-two-b', logIndex: 0n, value: 1n, block: 7501n });
      const response = await worker.fetch(
        req('/__ingest', {
          method: 'POST',
          ...withAuth(TOKEN),
          body: JSON.stringify({ fromBlock: '7501', toBlock: '7501', toBlockHash: hash('tb'), logs: [mintA, mintB] }),
        }),
        testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }),
        fakeCtx()
      );
      expect(response.status).toBe(200);

      expect(await discoveryRow(CANDIDATE_ADDR)).toBeTruthy();
      expect(await discoveryRow(OTHER_CANDIDATE_ADDR)).toBeTruthy();
      expect(await reviewAlerts()).toHaveLength(2);
    } finally {
      uninstall();
    }
  }, 60_000);

  it('candidate recording still happens on a cursor conflict (409 stale)', async () => {
    await seedTokens(env.DB);
    await seedCursor(7600, hash('cursor7600'));

    const originalBatch = env.DB.batch.bind(env.DB);
    let injected = false;
    (env.DB as any).batch = async (statements: any[]) => {
      if (!injected) {
        injected = true;
        await env.DB.prepare('UPDATE cursors SET last_block = ?, last_block_hash = ?, updated_at = ? WHERE id = 1')
          .bind(7700, hash('cursor7700-concurrent'), new Date().toISOString())
          .run();
      }
      return originalBatch(statements);
    };

    try {
      const mint = rawLog({ address: CANDIDATE_ADDR, from: ZERO_ADDR, to: ADBE_TREASURY, tx: 'tx-conflict-discover', logIndex: 0n, value: 1n, block: 7601n });
      const response = await worker.fetch(
        req('/__ingest', {
          method: 'POST',
          ...withAuth(TOKEN),
          body: JSON.stringify({ fromBlock: '7601', toBlock: '7601', toBlockHash: hash('tb'), logs: [mint] }),
        }),
        testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }),
        fakeCtx()
      );
      expect(response.status).toBe(409); // the cursor race itself, unaffected by the discovery query

      const row = await discoveryRow(CANDIDATE_ADDR);
      expect(row).toBeTruthy(); // still recorded despite the cursor conflict
      expect(row.mint_count).toBe(1);
      expect(await reviewAlerts()).toHaveLength(1);
    } finally {
      (env.DB as any).batch = originalBatch;
    }
  }, 60_000);
});

/**
 * `recordDiscoveryCandidates` hardening: full log validation (transfer signature, mint recipient must
 * be a known platform emission address, address/topic format), an atomic INSERT deciding the alert,
 * and no unbounded existence-check IN-clause.
 */
describe('POST /__ingest — discovery candidates hardening', () => {
  const CANDIDATE_ADDR = '0x9999999999999999999999999999999999999a99';
  const NON_PLATFORM_ADDR = '0x7777777777777777777777777777777777777a77'; // a "treasury-shaped" recipient that is NOT the real platform address

  beforeEach(async () => {
    await resetDb();
  });

  async function discoveryRow(address: string) {
    return (await env.DB.prepare('SELECT * FROM discovery_candidates WHERE address = ?').bind(address).first()) as any;
  }
  async function reviewAlerts() {
    return ((await env.DB.prepare("SELECT * FROM alerts_outbox WHERE alert_type = 'discovery_candidate'").all()).results ?? []) as any[];
  }
  async function post(fromBlock: number, toBlock: number, logs: unknown[]) {
    return worker.fetch(
      req('/__ingest', {
        method: 'POST',
        ...withAuth(TOKEN),
        body: JSON.stringify({ fromBlock: String(fromBlock), toBlock: String(toBlock), toBlockHash: hash('tb'), logs }),
      }),
      testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }),
      fakeCtx()
    );
  }

  it('a mint whose recipient is not a known platform emission address is not recorded', async () => {
    const uninstall = assertNoRpc();
    try {
      await seedTokens(env.DB);
      await seedCursor(8000, hash('cursor8000'));

      const mint = rawLog({ address: CANDIDATE_ADDR, from: ZERO_ADDR, to: NON_PLATFORM_ADDR, tx: 'tx-non-platform', logIndex: 0n, value: 5n, block: 8001n });
      const response = await post(8001, 8001, [mint]);
      expect(response.status).toBe(200);

      expect(await discoveryRow(CANDIDATE_ADDR)).toBeFalsy();
      expect(await reviewAlerts()).toHaveLength(0);
    } finally {
      uninstall();
    }
  }, 60_000);

  it('a log whose topics[0] is not the Transfer signature is not recorded', async () => {
    const uninstall = assertNoRpc();
    try {
      await seedTokens(env.DB);
      await seedCursor(8100, hash('cursor8100'));

      const notATransfer = rawLog({ address: CANDIDATE_ADDR, from: ZERO_ADDR, to: ADBE_TREASURY, tx: 'tx-wrong-sig', logIndex: 0n, value: 5n, block: 8101n });
      notATransfer.topics[0] = '0x' + 'ab'.repeat(32); // some other event signature entirely
      const response = await post(8101, 8101, [notATransfer]);
      expect(response.status).toBe(200);

      expect(await discoveryRow(CANDIDATE_ADDR)).toBeFalsy();
      expect(await reviewAlerts()).toHaveLength(0);
    } finally {
      uninstall();
    }
  }, 60_000);

  it('a malformed candidate `address` is not recorded and does not throw', async () => {
    const uninstall = assertNoRpc();
    try {
      await seedTokens(env.DB);
      await seedCursor(8200, hash('cursor8200'));

      const malformed = rawLog({ address: CANDIDATE_ADDR, from: ZERO_ADDR, to: ADBE_TREASURY, tx: 'tx-malformed-addr', logIndex: 0n, value: 5n, block: 8201n });
      malformed.address = '0xnotarealaddress';
      const response = await post(8201, 8201, [malformed]);
      expect(response.status).toBe(200); // no throw, no crash — clean 200 with nothing recorded

      expect(await discoveryRow('0xnotarealaddress')).toBeFalsy();
      expect(await reviewAlerts()).toHaveLength(0);
    } finally {
      uninstall();
    }
  }, 60_000);

  it('a malformed topics[2] is not recorded and does not throw', async () => {
    const uninstall = assertNoRpc();
    try {
      await seedTokens(env.DB);
      await seedCursor(8300, hash('cursor8300'));

      const malformed = rawLog({ address: CANDIDATE_ADDR, from: ZERO_ADDR, to: ADBE_TREASURY, tx: 'tx-malformed-topic', logIndex: 0n, value: 5n, block: 8301n });
      malformed.topics[2] = '0xdead'; // far short of a real 32-byte topic
      const response = await post(8301, 8301, [malformed]);
      expect(response.status).toBe(200);

      expect(await discoveryRow(CANDIDATE_ADDR)).toBeFalsy();
      expect(await reviewAlerts()).toHaveLength(0);
    } finally {
      uninstall();
    }
  }, 60_000);

  it('an address that already has a candidate row widens but queues no second alert: the INSERT ON CONFLICT outcome decides', async () => {
    const uninstall = assertNoRpc();
    try {
      await seedTokens(env.DB);
      await seedCursor(8400, hash('cursor8400'));
      // Simulates a row someone else already claimed (an earlier tick, or a concurrent relay
      // caller) — inserted directly, bypassing this handler entirely.
      await env.DB.prepare(
        'INSERT INTO discovery_candidates (address, first_block, last_block, mint_count, first_seen_at) VALUES (?, ?, ?, ?, ?)'
      )
        .bind(CANDIDATE_ADDR, 8390, 8390, 1, hash('preexisting'))
        .run();

      const mint = rawLog({ address: CANDIDATE_ADDR, from: ZERO_ADDR, to: ADBE_TREASURY, tx: 'tx-already-claimed', logIndex: 0n, value: 5n, block: 8401n });
      const response = await post(8401, 8401, [mint]);
      expect(response.status).toBe(200);

      const row = await discoveryRow(CANDIDATE_ADDR);
      expect(row.first_block).toBe(8390); // MIN preserved from the pre-existing row
      expect(row.last_block).toBe(8401); // widened by this call
      expect(row.mint_count).toBe(2); // 1 (pre-existing) + 1 (this call)
      expect(await reviewAlerts()).toHaveLength(0); // no alert — this call did NOT win the claim
    } finally {
      uninstall();
    }
  }, 60_000);

  it('more than 100 distinct unknown addresses in one POST each get a row and an alert without throwing', async () => {
    const uninstall = assertNoRpc();
    try {
      await seedTokens(env.DB);
      await seedCursor(8500, hash('cursor8500'));

      const N = 150; // comfortably past D1's 100-bound-parameter cap the old SELECT would have hit
      const logs = Array.from({ length: N }, (_, i) => {
        const addr = `0x${(9000 + i).toString(16).padStart(40, '0')}`;
        return rawLog({ address: addr, from: ZERO_ADDR, to: ADBE_TREASURY, tx: `tx-burst-${i}`, logIndex: 0n, value: 1n, block: 8501n });
      });

      const response = await post(8501, 8501, logs);
      expect(response.status).toBe(200);

      const rows = ((await env.DB.prepare('SELECT COUNT(*) as c FROM discovery_candidates').first()) as any).c;
      expect(rows).toBe(N);
      const alerts = await reviewAlerts();
      expect(alerts).toHaveLength(N);
    } finally {
      uninstall();
    }
  }, 60_000);
});

// Fixed 2026-10-13: GET /__ingest/next hands the relay an address-unscoped discovery
// query, so logs from any contract reach this body. One of them with data '0x' (an ERC-721 Transfer,
// or a bare log3) used to fail the shape check and 400 the whole chunk; the relay then retried the same
// fromBlock forever. More than MAX_LOGS_PER_CHUNK of them did the same through the cap.
describe('POST /__ingest — foreign (untracked-address) logs never stall the chunk', () => {
  const FOREIGN_ADDR = '0x9999999999999999999999999999999999999a99';

  beforeEach(async () => {
    await resetDb();
  });

  async function post(fromBlock: number, toBlock: number, logs: unknown[]) {
    return worker.fetch(
      req('/__ingest', {
        method: 'POST',
        ...withAuth(TOKEN),
        body: JSON.stringify({ fromBlock: String(fromBlock), toBlock: String(toBlock), toBlockHash: hash('tb'), logs }),
      }),
      testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }),
      fakeCtx()
    );
  }
  async function eventTxs(): Promise<string[]> {
    return (((await env.DB.prepare('SELECT tx_hash FROM events ORDER BY tx_hash').all()).results ?? []) as any[]).map((r) => r.tx_hash);
  }
  async function cursor(): Promise<number> {
    return ((await env.DB.prepare('SELECT last_block FROM cursors WHERE id = 1').first()) as any).last_block;
  }

  it('a tracked-token log plus a foreign log with data 0x: 200, the tracked log is written, the foreign one ignored', async () => {
    const uninstall = assertNoRpc();
    try {
      await seedTokens(env.DB);
      await seedCursor(9000, hash('cursor9000'));

      const tracked = rawLog({ address: ADBE_ADDR, from: ADBE_TREASURY, to: RECIPIENT, tx: 'tx-tracked', logIndex: 0n, value: 7n, block: 9001n });
      const nft = { ...rawLog({ address: FOREIGN_ADDR, from: ZERO_ADDR, to: ADBE_TREASURY, tx: 'tx-nft', logIndex: 1n, value: 0n, block: 9001n }), data: '0x' };

      const response = await post(9001, 9002, [nft, tracked]);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ inserted: 1, cursor: '9002' });
      expect(await eventTxs()).toEqual([hash('tx-tracked')]);
      expect(await cursor()).toBe(9002);
      // Dropped silently: not a discovery candidate, not an error, no alert.
      expect(await env.DB.prepare('SELECT * FROM discovery_candidates').first()).toBeFalsy();
      expect(((await env.DB.prepare('SELECT COUNT(*) as c FROM alerts_outbox').first()) as any).c).toBe(0);
    } finally {
      uninstall();
    }
  }, 60_000);

  it('other malformed foreign logs (short topics, bad logIndex, out-of-range block) are dropped, the chunk still lands', async () => {
    const uninstall = assertNoRpc();
    try {
      await seedTokens(env.DB);
      await seedCursor(9100, hash('cursor9100'));

      const tracked = rawLog({ address: ADBE_ADDR, from: ADBE_TREASURY, to: RECIPIENT, tx: 'tx-tracked', logIndex: 0n, value: 7n, block: 9101n });
      const base = rawLog({ address: FOREIGN_ADDR, from: ZERO_ADDR, to: ADBE_TREASURY, tx: 'tx-foreign', logIndex: 1n, value: 1n, block: 9101n });
      const foreign = [
        { ...base, topics: base.topics.slice(0, 2) },
        { ...base, logIndex: 'nope' },
        { ...base, blockNumber: numberToHex(9999n) },
        { ...base, data: undefined },
      ];

      const response = await post(9101, 9101, [...foreign, tracked]);
      expect(response.status).toBe(200);
      expect(await eventTxs()).toEqual([hash('tx-tracked')]);
      expect(await cursor()).toBe(9101);
      expect(await env.DB.prepare('SELECT * FROM discovery_candidates').first()).toBeFalsy();
    } finally {
      uninstall();
    }
  }, 60_000);

  it('more than MAX_LOGS_PER_CHUNK well-formed foreign logs: 200, truncated to the discovery cap, the tracked log still written', async () => {
    const uninstall = assertNoRpc();
    try {
      await seedTokens(env.DB);
      await seedCursor(9200, hash('cursor9200'));

      const tracked = rawLog({ address: ADBE_ADDR, from: ADBE_TREASURY, to: RECIPIENT, tx: 'tx-tracked', logIndex: 0n, value: 7n, block: 9201n });
      const N = 6000;
      const flood = Array.from({ length: N }, (_, i) =>
        rawLog({ address: FOREIGN_ADDR, from: ZERO_ADDR, to: ADBE_TREASURY, tx: `tx-flood-${i}`, logIndex: BigInt(i + 1), value: 1n, block: 9201n })
      );

      const response = await post(9201, 9201, [...flood, tracked]);
      expect(response.status).toBe(200);
      expect(await eventTxs()).toEqual([hash('tx-tracked')]);
      expect(await cursor()).toBe(9201);
      // Discovery still works on what it kept, and kept no more than its own cap.
      const row = (await env.DB.prepare('SELECT mint_count FROM discovery_candidates WHERE address = ?').bind(FOREIGN_ADDR).first()) as any;
      expect(row.mint_count).toBeGreaterThan(0);
      expect(row.mint_count).toBeLessThan(N);
    } finally {
      uninstall();
    }
  }, 120_000);

  it('a malformed tracked-token log (data 0x) is still rejected with 400, nothing written', async () => {
    const uninstall = assertNoRpc();
    try {
      await seedTokens(env.DB);
      await seedCursor(9300, hash('cursor9300'));

      const good = rawLog({ address: ADBE_ADDR, from: ADBE_TREASURY, to: RECIPIENT, tx: 'tx-good', logIndex: 0n, value: 7n, block: 9301n });
      const bad = { ...rawLog({ address: ADBE_ADDR.toUpperCase().replace('0X', '0x'), from: SENDER, to: RECIPIENT, tx: 'tx-bad', logIndex: 1n, value: 0n, block: 9301n }), data: '0x' };

      const response = await post(9301, 9301, [good, bad]);
      expect(response.status).toBe(400);
      expect(await eventTxs()).toEqual([]);
      expect(await cursor()).toBe(9300);
    } finally {
      uninstall();
    }
  }, 60_000);
});

describe('one query builder for the tick and the relay', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('GET /__ingest/next and ingest() issue identical queries, including the platform address sets', async () => {
    const ids = await seedTokens(env.DB);
    const tokenByAddr: TokenByAddr = new Map(
      REGISTRY.map((e) => [e.address.toLowerCase(), { id: ids.get(e.address.toLowerCase())!, treasuries: e.treasuries, redemptions: e.redemptions }])
    );
    const cursorSeed = 1_000_000;
    await seedCursor(cursorSeed, hash('cursor-identical-queries'));

    const uninstall = installRpcMock();
    let relayQueries: Array<Array<string | string[] | null>>;
    let relayDiscovery: { topics: unknown[] } | null;
    try {
      const response = await worker.fetch(req('/__ingest/next', withAuth(TOKEN)), testEnv({ DEBUG_TRIGGER_TOKEN: TOKEN }), fakeCtx());
      const body = (await response.json()) as { queries: typeof relayQueries; discoveryQuery: typeof relayDiscovery };
      relayQueries = body.queries;
      relayDiscovery = body.discoveryQuery;
    } finally {
      uninstall();
    }

    const tickQueries: unknown[] = [];
    const client = createPublicClient({
      transport: custom({
        request: async ({ method, params }: any) => {
          if (method === 'eth_getLogs') {
            tickQueries.push(params[0].topics);
            return [];
          }
          if (method === 'eth_getBlockByNumber') return { number: params[0], hash: hash('chunk-hash') };
          throw new Error(`unmocked ${method}`);
        },
      }),
    });
    const anchor = { number: BigInt(cursorSeed + 5), hash: hash('anchor') };
    const result = await ingest(env.DB, client, tokenByAddr, anchor);
    expect('stalled' in result).toBe(false);

    expect(tickQueries).toEqual(relayQueries);
    expect(tickQueries.length).toBe(4);

    const platformTopics = [...PLATFORM_TREASURY_ADDRESSES, ...PLATFORM_REDEMPTION_ADDRESSES].map(addrTopic);
    const fromTreasury = relayQueries[2][1] as string[];
    for (const t of platformTopics) expect(fromTreasury).toContain(t);
    expect(relayQueries[3][2]).toEqual(fromTreasury);
    expect(relayDiscovery).toEqual({ topics: [TRANSFER_TOPIC, ZERO_TOPIC, fromTreasury] });
  }, 60_000);

  it('a token with no attribution of its own still queries the platform treasury and redemption addresses', () => {
    const bare: TokenByAddr = new Map([['0x9999999999999999999999999999999999999a99', { id: 1, treasuries: [], redemptions: [] }]]);
    const { queries, treasuryTopics } = buildChunkQueries(bare);
    expect(new Set(treasuryTopics)).toEqual(
      new Set([...PLATFORM_TREASURY_ADDRESSES, ...PLATFORM_REDEMPTION_ADDRESSES].map(addrTopic))
    );
    expect(queries[2]).toEqual([TRANSFER_TOPIC, treasuryTopics]);
    expect(queries[3]).toEqual([TRANSFER_TOPIC, null, treasuryTopics]);
  });
});
