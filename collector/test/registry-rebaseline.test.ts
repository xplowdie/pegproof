import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { createPublicClient, custom, numberToHex, encodeFunctionData, parseAbi, padHex, toHex } from 'viem';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';
import { rebaselineOnRegistryChanges, __resetTokensSeededForTests } from '../src/index.js';
import { runTickFast } from './runtick-helper.js';
import { REGISTRY, seedTokens } from '../src/registry.gen.js';
import { takeSnapshots, type SnapshotToken } from '../src/snapshots.js';
import { runR0 } from '../src/detect-r0.js';
import type { Anchors, AnchorPoint, Clients } from '../src/chain.js';
import type { Env } from '../src/env.js';

const erc20 = parseAbi(['function totalSupply() view returns (uint256)', 'function balanceOf(address) view returns (uint256)']);
const u256 = (n: bigint) => padHex(toHex(n), { size: 32 });
function totalSupplyData() {
  return encodeFunctionData({ abi: erc20, functionName: 'totalSupply' });
}
function balanceOfData(addr: string) {
  return encodeFunctionData({ abi: erc20, functionName: 'balanceOf', args: [addr as `0x${string}`] });
}
function callKey(to: string, data: string) {
  return `${to.toLowerCase()}|${data.toLowerCase()}`;
}
function mockPinned(callHandlers: Record<string, () => string>) {
  return createPublicClient({
    transport: custom(
      {
        request: async ({ method, params }: any) => {
          if (method === 'eth_call') {
            const { to, data } = params[0];
            const handler = callHandlers[callKey(to, data)];
            if (!handler) throw new Error('execution reverted'); // e.g. multiplier/balanceOf, unmocked -> legitimate "none"
            return handler();
          }
          throw new Error(`unmocked method ${method}`);
        },
      },
      { retryCount: 0 }
    ),
  });
}
function anchorsAt(number: bigint): Anchors {
  const point: AnchorPoint = { number, hash: hash(`anchor${number}`) };
  return { anchor: point, finalized: point };
}

/**
 * A token's `treasury_addresses`/
 * `redemption_addresses` changing (e.g. a platform-role migration, or attribute-emission.mjs
 * re-attributing a token) must open a `rebaseline` incident for that token, so snapshots.ts's
 * EXISTING "unresolved rebaseline incident forces a fresh is_baseline=1 row" mechanism restarts
 * R0's reconciliation era exactly at the semantic change — the production incidents 8168/8169
 * (GME, a false divergence pair caused by the burn/redemption role-separation deploy having no
 * such mechanism at the time) are the motivating case.
 *
 * These tests exercise `rebaselineOnRegistryChanges` directly (fast, isolates the diff logic from
 * the real-seed gate's rarity) plus one full-chain test through `runTick` (proves the wiring: a
 * stale stored address set really does get diffed against the live REGISTRY and opens the
 * incident on the next real seed, exactly the path a fresh deploy exercises).
 */

const ADBE_ADDR = '0x232b8ed6377be97813853b0ac104c4cda8378d1b';
const ADBE_TREASURY = '0xcfaece2151502da2a21d47234ae1f08618a60a94';
const FAKE_OLD_TREASURY = '0x1234567890123456789012345678901234567890';
const NOW = '2026-09-11T12:00:00.000Z';

function hash(seed: string): string {
  return '0x' + seed.padEnd(64, '0').slice(0, 64);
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
  // events_buckets/public_token_summary reference tokens(id) and are populated by step
  // 6b's materializer pass on every real tick this file drives — must clear before 'tokens'.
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
    'balance_snapshots',
    'anomalies',
    'integrity_incidents',
    'gaps',
    'ticks',
    'alerts_outbox',
    'ingest_dirty',
    'dirty_watermarks',
  ]) {
    await env.DB.exec(`DELETE FROM ${table}`);
  }
}

async function incidentRows() {
  return ((await env.DB.prepare('SELECT * FROM integrity_incidents ORDER BY id').all()).results ?? []) as any[];
}

describe('rebaselineOnRegistryChanges', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('a token with NO prior row (brand new) opens no incident — nothing to change FROM', async () => {
    const tokenIdByAddr = await seedTokens(env.DB); // real seed — REGISTRY's current values are what's "prior" going forward
    const count = await rebaselineOnRegistryChanges(env.DB, new Map(), tokenIdByAddr, NOW);
    expect(count).toBe(0);
    expect(await incidentRows()).toEqual([]);
  });

  it('a prior row whose address sets EXACTLY match the live REGISTRY entry (even in a different array order) opens no incident', async () => {
    const tokenIdByAddr = await seedTokens(env.DB);
    const adbe = REGISTRY.find((e) => e.address === ADBE_ADDR)!;
    const priorByAddr = new Map([
      [ADBE_ADDR, { treasury_addresses: JSON.stringify([...adbe.treasuries].reverse()), redemption_addresses: JSON.stringify([...adbe.redemptions].reverse()) }],
    ]);

    const count = await rebaselineOnRegistryChanges(env.DB, priorByAddr, tokenIdByAddr, NOW);
    expect(count).toBe(0);
    expect(await incidentRows()).toEqual([]);
  });

  it('a prior row whose TREASURY set differs from the live REGISTRY entry opens exactly one rebaseline incident, resolved=0, naming the ticker', async () => {
    const tokenIdByAddr = await seedTokens(env.DB);
    const adbeId = tokenIdByAddr.get(ADBE_ADDR)!;
    const priorByAddr = new Map([[ADBE_ADDR, { treasury_addresses: JSON.stringify([FAKE_OLD_TREASURY]), redemption_addresses: JSON.stringify([]) }]]);

    const count = await rebaselineOnRegistryChanges(env.DB, priorByAddr, tokenIdByAddr, NOW);
    expect(count).toBe(1);

    const incidents = await incidentRows();
    expect(incidents.length).toBe(1);
    expect(incidents[0].token_id).toBe(adbeId);
    expect(incidents[0].type).toBe('rebaseline');
    expect(incidents[0].resolved).toBe(0);
    expect(incidents[0].opened_at).toBe(NOW);
    expect(incidents[0].details).toMatch(/treasury/);
    expect(incidents[0].details).toMatch(/ticker=ADBE/);
  });

  it('a prior row whose REDEMPTION set differs (treasury unchanged) still opens a rebaseline incident, naming redemption specifically', async () => {
    const tokenIdByAddr = await seedTokens(env.DB);
    const adbe = REGISTRY.find((e) => e.address === ADBE_ADDR)!;
    const priorByAddr = new Map([
      [ADBE_ADDR, { treasury_addresses: JSON.stringify(adbe.treasuries), redemption_addresses: JSON.stringify(['0xdeaddeaddeaddeaddeaddeaddeaddeaddeaddead']) }],
    ]);

    await rebaselineOnRegistryChanges(env.DB, priorByAddr, tokenIdByAddr, NOW);
    const incidents = await incidentRows();
    expect(incidents.length).toBe(1);
    expect(incidents[0].details).toMatch(/redemption/);
    expect(incidents[0].details).not.toMatch(/treasury\+/); // treasury alone didn't change — only redemption should be named
  });

  it('multiple changed tokens in one call open one incident EACH, written in a single batch', async () => {
    const tokenIdByAddr = await seedTokens(env.DB);
    const changedEntries = REGISTRY.slice(0, 15);
    const priorByAddr = new Map(
      changedEntries.map((e) => [e.address, { treasury_addresses: JSON.stringify([FAKE_OLD_TREASURY]), redemption_addresses: JSON.stringify([]) }])
    );

    const count = await rebaselineOnRegistryChanges(env.DB, priorByAddr, tokenIdByAddr, NOW);
    expect(count).toBe(15);
    const incidents = await incidentRows();
    expect(incidents.length).toBe(15);
    expect(incidents.every((i) => i.type === 'rebaseline' && i.resolved === 0)).toBe(true);
    const incidentTokenIds = incidents.map((i) => i.token_id).sort((a, b) => a - b);
    const expectedTokenIds = changedEntries.map((e) => tokenIdByAddr.get(e.address)!).sort((a, b) => a - b);
    expect(incidentTokenIds).toEqual(expectedTokenIds);
  });

  it('a token whose redemption_addresses column is NULL (legacy/never-migrated row) is treated as an empty set, not a crash', async () => {
    const tokenIdByAddr = await seedTokens(env.DB);
    const adbe = REGISTRY.find((e) => e.address === ADBE_ADDR)!;
    // redemption_addresses NULL, treasury unchanged -> incident opens only if ADBE's live
    // REGISTRY entry actually HAS redemptions (it does, per the fixture used across this test
    // file) -- proves NULL is read as [] rather than throwing on JSON.parse(null).
    const priorByAddr = new Map([[ADBE_ADDR, { treasury_addresses: JSON.stringify(adbe.treasuries), redemption_addresses: null }]]);

    const count = await rebaselineOnRegistryChanges(env.DB, priorByAddr, tokenIdByAddr, NOW);
    expect(count).toBe(adbe.redemptions.length > 0 ? 1 : 0);
  });
});

describe('full closure of the loop: registry change -> rebaseline incident -> forced fresh baseline -> R0 does not flag the semantic delta', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('a registry address-set change opens a rebaseline incident, the NEXT snapshot for that token is forced is_baseline=1 (resolving the incident), and R0 correctly refuses to reconcile across the era boundary', async () => {
    const tokenIdByAddr = await seedTokens(env.DB);
    const adbeId = tokenIdByAddr.get(ADBE_ADDR)!;

    // OLD era: a baseline snapshot under the semantics BEFORE the registry change, plus one more
    // snapshot that would, on its own, look like a clean reconciliation under the OLD role split
    // (irrelevant here -- R0 must never even LOOK at these once the era turns over).
    await env.DB
      .prepare(
        `INSERT INTO balance_snapshots (token_id, ts, block, block_hash, treasury_balance, total_supply, ui_multiplier, is_baseline, finalized)
         VALUES (?, ?, 100, ?, '500', '1000', NULL, 1, 1)`
      )
      .bind(adbeId, '2026-09-11T10:00:00.000Z', hash('old-era-block-100'))
      .run();
    // takeSnapshots' hasSnapshot check now reads tokens.last_snapshot_ts instead
    // of MAX(ts) — stamping it here preserves this test's actual premise (ADBE already HAS a
    // baseline; it's the rebaseline incident below, not a missing snapshot, that forces the next
    // one to be a fresh is_baseline=1 row) rather than accidentally passing for the wrong reason.
    await env.DB.prepare('UPDATE tokens SET last_snapshot_ts = ? WHERE id = ?').bind('2026-09-11T10:00:00.000Z', adbeId).run();

    // The registry changes (this is the trigger): the address stored for ADBE's treasury no
    // longer matches what the LIVE REGISTRY says -- opens the rebaseline incident.
    const priorByAddr = new Map([[ADBE_ADDR, { treasury_addresses: JSON.stringify([FAKE_OLD_TREASURY]), redemption_addresses: JSON.stringify([]) }]]);
    const rebaselineCount = await rebaselineOnRegistryChanges(env.DB, priorByAddr, tokenIdByAddr, '2026-09-11T11:00:00.000Z');
    expect(rebaselineCount).toBe(1);

    // NEXT snapshot for ADBE under the NEW semantics -- some arbitrary new numbers that would, if
    // wrongly reconciled against the OLD-era baseline above, produce a false divergence (treasury
    // 500->900 with NO events recorded at all would normally be an r0a_divergence).
    const pinnedMock = mockPinned({
      [callKey(ADBE_ADDR, totalSupplyData())]: () => u256(1000n),
      [callKey(ADBE_ADDR, balanceOfData(ADBE_TREASURY))]: () => u256(900n),
    });
    const clients: Clients = { pinned: pinnedMock, logs: pinnedMock };
    const tokens: SnapshotToken[] = [{ id: adbeId, address: ADBE_ADDR, treasuries: [ADBE_TREASURY] }];
    const snapResult = await takeSnapshots(env.DB, clients, tokens, anchorsAt(200n), '2026-09-11T12:00:00.000Z');
    expect(snapResult).toEqual({ written: 1, errors: 0 });

    const rows = ((await env.DB.prepare('SELECT * FROM balance_snapshots WHERE token_id = ? ORDER BY block').bind(adbeId).all()).results ?? []) as any[];
    expect(rows.length).toBe(2);
    expect(rows[1].is_baseline).toBe(1); // forced fresh baseline, per snapshots.ts's existing rebaseline mechanism
    expect(rows[1].total_supply).toBe('1000');
    expect(rows[1].treasury_balance).toBe('900');

    const resolvedIncident = ((await env.DB.prepare("SELECT * FROM integrity_incidents WHERE type = 'rebaseline'").first()) as any);
    expect(resolvedIncident.resolved).toBe(1); // the SAME mechanism resolved it when the fresh baseline landed

    // R0, run over this token now: the two most recent snapshots are (block 100, OLD era) and
    // (block 200, is_baseline=1, NEW era) -- detect-r0.ts's own era-isolation rule (a baseline as
    // the most recent snapshot is never paired with an older, pre-baseline snapshot) must return
    // 'ok' and write NOTHING, despite the treasury/supply numbers looking wildly divergent across
    // the two rows.
    const r0Result = await runR0(env.DB, adbeId, [ADBE_TREASURY], '2026-09-11T12:05:00.000Z', 999_999);
    expect(r0Result).toBe('ok');
    const incidentsAfterR0 = ((await env.DB.prepare('SELECT * FROM integrity_incidents').all()).results ?? []) as any[];
    expect(incidentsAfterR0.length).toBe(1); // still just the (now-resolved) rebaseline incident -- R0 opened nothing new
  });
});

describe('registry-change rebaseline — full chain through runTick', () => {
  const ANCHOR_NUM = 9_700_000n;
  const ANCHOR_HASH = hash('rebaseline-anchor');

  function testEnv(): Env {
    return {
      DB: env.DB,
      RH_RPC: 'https://unused.invalid',
      ALCHEMY_KEY: undefined,
      ANCHOR_MODE: 'alchemy-finalized',
      TELEGRAM_BOT_TOKEN: undefined,
      TELEGRAM_CHAT_ID: undefined,
    };
  }

  function buildAnchorOnlyClients(): Clients {
    const pinned = createPublicClient({
      transport: custom(
        {
          request: async ({ method, params }: any) => {
            if (method === 'eth_getBlockByNumber') {
              const tag = params[0];
              if (tag === 'safe' || tag === 'finalized') return { number: numberToHex(ANCHOR_NUM), hash: ANCHOR_HASH };
              throw new Error(`unexpected eth_getBlockByNumber tag: ${JSON.stringify(params)}`);
            }
            throw new Error(`unmocked method: ${method}`);
          },
        },
        { retryCount: 0 }
      ),
    });
    return { pinned, logs: pinned };
  }

  beforeEach(async () => {
    await resetDb();
    __resetTokensSeededForTests();
  });

  it('a token whose STORED treasury_addresses is stale relative to the live REGISTRY gets a rebaseline incident opened on the tick that performs the next real seed, using that tick\'s own nowIso', async () => {
    // Simulates the exact production scenario: `tokens` already has a row for ADBE from a PRIOR
    // deploy's registry (a different treasury address) -- this deploy's REGISTRY has since moved
    // to the real ADBE_TREASURY (attribute-emission.mjs, or a manual platform-role edit).
    await env.DB.prepare(
      'INSERT INTO tokens (address, ticker, decimals, emission_mechanism, treasury_addresses, redemption_addresses) VALUES (?, ?, ?, ?, ?, ?)'
    )
      .bind(ADBE_ADDR, 'ADBE', 18, 'treasury', JSON.stringify([FAKE_OLD_TREASURY]), JSON.stringify([]))
      .run();
    // Every OTHER registry token also pre-seeded with a baseline so this off-hour tick has nothing
    // else due (isolates the assertion to the ADBE rebaseline path) -- but ADBE itself does NOT
    // get a pre-existing balance_snapshots row here deliberately: seedTokens' own UPSERT (called
    // from ensureTokenIdByAddr below) is what must actually run and trigger the diff; a
    // balance_snapshots row would need a real tokens.id, and ADBE's row above doesn't have an id
    // assigned by seedTokens yet (INSERT above used the identity/rowid default), so this test
    // keeps ADBE snapshot-less and just asserts on the OPENED incident, not the forced-baseline
    // follow-through (already covered generically by snapshots.test.ts's rebaseline-coordination suite).
    await env.DB.prepare('INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, ?, ?, ?)')
      .bind(Number(ANCHOR_NUM), ANCHOR_HASH, NOW)
      .run();

    const result = await runTickFast(env.DB, buildAnchorOnlyClients(), testEnv(), NOW);
    expect(result.ok).toBe(true);

    const incidents = await incidentRows();
    const rebaselineIncidents = incidents.filter((i) => i.type === 'rebaseline');
    expect(rebaselineIncidents.length).toBe(1);
    expect(rebaselineIncidents[0].opened_at).toBe(NOW); // this tick's own nowIso, not wall-clock time
    expect(rebaselineIncidents[0].details).toMatch(/treasury/);
    expect(rebaselineIncidents[0].details).toMatch(/ticker=ADBE/);
  }, 60_000);

  it('a brand-new isolate\'s FIRST real seed (nothing stored yet -- the common bootstrap case) opens NO rebaseline incidents, since every token is new, not changed', async () => {
    const result = await runTickFast(env.DB, buildAnchorOnlyClients(), testEnv(), NOW);
    expect(result.ok).toBe(true);
    expect((await incidentRows()).filter((i) => i.type === 'rebaseline')).toEqual([]);
  }, 60_000);
});
