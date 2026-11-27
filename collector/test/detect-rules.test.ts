import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';
import { mintOutsideEmission, runRules, r1Evaluate, R1_HISTORY_MIN_N, R1_FLOOR_MULTIPLIER, type RuleEventInput, type RuleSnapshotInput, type RuleTokenMeta } from '../src/detect-rules.js';
import { PLATFORM_TREASURY_ADDRESSES, PLATFORM_REDEMPTION_ADDRESSES } from '../src/registry.gen.js';

const TOKEN_ID = 1;
const TREASURY = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const USER_A = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const USER_B = '0xcccccccccccccccccccccccccccccccccccccccc';
const USER_C = '0xdddddddddddddddddddddddddddddddddddddddd';
const USER_D = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'.slice(0, 42);
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const NOW = '2026-09-02T12:00:00.000Z';

const TOKEN = (tons: number) => (BigInt(tons) * 10n ** 18n).toString();
const TOKEN_DEC = (whole: number, tenths: number) => ((BigInt(whole) * 10n ** 18n) + (BigInt(tenths) * 10n ** 17n)).toString();
const TOKEN_CENTS = (whole: number, hundredths: number) =>
  (BigInt(whole) * 10n ** 18n + BigInt(hundredths) * 10n ** 16n).toString();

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
  await env.DB.exec('DELETE FROM anomalies');
  await env.DB.exec('DELETE FROM integrity_incidents');
  await env.DB.exec('DELETE FROM events');
  await env.DB.exec('DELETE FROM balance_snapshots');
  await env.DB.exec('DELETE FROM token_history_proof');
  await env.DB.exec('DELETE FROM token_days');
  await env.DB.exec('DELETE FROM public_token_series');
  await env.DB.exec('DELETE FROM tokens');
}

async function seedToken(id: number, address: string, treasuries: readonly string[] = [TREASURY]) {
  await env.DB.prepare(
    'INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (?, ?, ?, ?, ?, ?)'
  )
    .bind(id, address, 'TEST', 18, treasuries.length > 0 ? 'treasury' : 'unknown', JSON.stringify(treasuries))
    .run();
}

let eventLogIndex = 0;

interface EventSeed {
  block: number;
  from: string;
  to: string;
  value: string;
  kind: string;
}

/** Seeds a row into `events` (mirroring ingest.ts's insert shape) and returns the matching RuleEventInput:
 * by the time runRules runs in a real tick, ingest has already written the new events. */
async function seedEvent(tokenId: number, e: EventSeed): Promise<RuleEventInput> {
  eventLogIndex += 1;
  const txHash = hash(`tx${eventLogIndex}`);
  const blockHash = hash(`block${e.block}`);
  const from = e.from.toLowerCase();
  const to = e.to.toLowerCase();
  await env.DB.prepare(
    `INSERT INTO events (token_id, block, block_hash, tx_hash, log_index, from_addr, to_addr, value, kind)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(tokenId, e.block, blockHash, txHash, eventLogIndex, from, to, e.value, e.kind)
    .run();
  return {
    token_id: tokenId,
    block: e.block,
    block_hash: blockHash,
    tx_hash: txHash,
    log_index: eventLogIndex,
    from_addr: from,
    to_addr: to,
    value: e.value,
    kind: e.kind,
  };
}

async function seedSnapshot(
  tokenId: number,
  block: number,
  uiMultiplier: string | null,
  isBaseline: boolean,
  ts = NOW
) {
  await env.DB.prepare(
    `INSERT INTO balance_snapshots
       (token_id, ts, block, block_hash, treasury_balance, total_supply, ui_multiplier, is_baseline, finalized)
     VALUES (?, ?, ?, ?, '0', '0', ?, ?, 1)`
  )
    .bind(tokenId, ts, block, hash(`block${block}`), uiMultiplier, isBaseline ? 1 : 0)
    .run();
}

async function anomalyRows() {
  return ((await env.DB.prepare('SELECT * FROM anomalies ORDER BY id').all()).results ?? []) as any[];
}

function meta(overrides: Partial<RuleTokenMeta> = {}): RuleTokenMeta {
  return { decimals: 18, emission: 'treasury', treasuries: [TREASURY], ...overrides };
}

describe('runRules R1-R5', () => {
  beforeEach(async () => {
    await resetDb();
    eventLogIndex = 0;
    await seedToken(TOKEN_ID, '0x1111111111111111111111111111111111111111', [TREASURY]);
  });

  describe('R1 — issuance/redemption/mint/burn size', () => {
    it('n<R1_HISTORY_MIN_N: never flags, even when the value clears every floor', async () => {
      // Sparse path off: r1Evaluate returns flagged:false whenever n<R1_HISTORY_MIN_N, however far the value
      // clears the floor. A real-dump shadow week gave 1,117 R1 signals with sparse-ON versus 40 with
      // sparse-OFF.
      for (let i = 0; i < 5; i++) {
        await seedEvent(TOKEN_ID, { block: 100 + i, from: TREASURY, to: USER_A, value: TOKEN(0), kind: 'issue' });
      }
      const candidate = await seedEvent(TOKEN_ID, {
        block: 200,
        from: TREASURY,
        to: USER_A,
        value: TOKEN(2), // clears the 1-token floor comfortably -- irrelevant now; n=5 is what gates it
        kind: 'issue',
      });

      const drafts = await runRules(env.DB, TOKEN_ID, [candidate], null, meta(), NOW);
      expect(drafts.filter((d) => d.rule === 'R1')).toEqual([]);

      const rows = await anomalyRows();
      expect(rows.filter((r) => r.rule === 'R1')).toEqual([]);
    });

    it('n<R1_HISTORY_MIN_N: does not flag when the value is also below the floor', async () => {
      for (let i = 0; i < 5; i++) {
        await seedEvent(TOKEN_ID, { block: 100 + i, from: TREASURY, to: USER_A, value: TOKEN(0), kind: 'issue' });
      }
      const candidate = await seedEvent(TOKEN_ID, {
        block: 200,
        from: TREASURY,
        to: USER_A,
        value: TOKEN_DEC(0, 5), // 0.5 tokens < 1-token floor
        kind: 'issue',
      });

      const drafts = await runRules(env.DB, TOKEN_ID, [candidate], null, meta(), NOW);
      expect(drafts.filter((d) => d.rule === 'R1')).toEqual([]);
    });

    it('absolute condition gates even a would-be-extreme value regardless of n (low-value events never flag)', async () => {
      const candidate = await seedEvent(TOKEN_ID, {
        block: 300,
        from: TREASURY,
        to: USER_A,
        value: TOKEN_DEC(0, 5), // 0.5 tokens < floor
        kind: 'issue',
      });
      const drafts = await runRules(env.DB, TOKEN_ID, [candidate], null, meta(), NOW);
      expect(drafts.filter((d) => d.rule === 'R1')).toEqual([]);
    });

    it('n>=50: flags when BOTH the floor and z>3 hold', async () => {
      // 50-value history, EXCLUDING the candidate: 25x9 tokens, 25x11 tokens -> mean=10,
      // population std=1 exactly, historic max=11 -> R1_FLOOR_MULTIPLIER x 11 = 33 tokens.
      for (let i = 0; i < 25; i++) await seedEvent(TOKEN_ID, { block: 2000 + i, from: TREASURY, to: USER_A, value: TOKEN(9), kind: 'issue' });
      for (let i = 0; i < 25; i++) await seedEvent(TOKEN_ID, { block: 2100 + i, from: TREASURY, to: USER_A, value: TOKEN(11), kind: 'issue' });

      // candidate = 40 tokens: clears the 33-token floor, and z = (40-10)/1 = 30 > 3.
      const candidate = await seedEvent(TOKEN_ID, { block: 2300, from: TREASURY, to: USER_A, value: TOKEN(40), kind: 'issue' });

      const drafts = await runRules(env.DB, TOKEN_ID, [candidate], null, meta(), NOW);
      const r1 = drafts.filter((d) => d.rule === 'R1');
      expect(r1.length).toBe(1);
      expect(r1[0].state).toBe('detected');
      expect(r1[0].magnitude).toBe(TOKEN(40));
    });

    // Not tested here: "clears the floor but z<=3". With R1_FLOOR_MULTIPLIER=3n it is unreachable: by
    // Popoviciu's inequality std <= max/2, so mean + R1_Z_THRESHOLD*std <= 2.5*max < 3*max, and any candidate
    // clearing the floor has z > R1_Z_THRESHOLD (derivation in detect-rules.ts). Self-inclusive history is
    // also impossible, since runR1 excludes the call's own events before calling r1Evaluate.

    it('near-zero circulating: 0.5% of it rounds to ~0, so the 1-token floor is the effective threshold', async () => {
      // A candidate against an empty history never flags (sparse path off), so seed a mature (n=R1_HISTORY_MIN_N)
      // background at a deliberately low scale (0.1 token, kind='issue'): r1Evaluate's own floor (3 x 0.1 =
      // 0.3 token) stays below the flat 1-token floor, which is what this test is about. The background is
      // seeded directly, not run through runRules.
      for (let i = 0; i < R1_HISTORY_MIN_N; i++) {
        await seedEvent(TOKEN_ID, { block: 550 + i, from: TREASURY, to: USER_A, value: TOKEN_DEC(0, 1), kind: 'issue' });
      }

      const latestSnapshot: RuleSnapshotInput = {
        block: 500,
        treasury_balance: '1000000000000000000', // 1 token
        total_supply: '1000000000000000010', // circulating = 10 raw units (near-zero)
      };

      // atFloor (exactly 1 token) clears runR1's circulating-based pre-filter (0.5% of a near-zero
      // circulating rounds to 0, so the flat 1-token decimalsFloor is the bar), r1Evaluate's floor (max(1,
      // 0.3) = 1 token) and the z-score (mean=0.1, std=0 -> z=+-Infinity), so it flags.
      const atFloor = await seedEvent(TOKEN_ID, { block: 600, from: TREASURY, to: USER_A, value: TOKEN(1), kind: 'issue' });
      const draftsAt = await runRules(env.DB, TOKEN_ID, [atFloor], latestSnapshot, meta(), NOW);
      expect(draftsAt.filter((d) => d.rule === 'R1').length).toBe(1);

      // belowFloor (1 token minus 1 wei) fails runR1's pre-filter before r1Evaluate is called.
      const belowFloor = await seedEvent(TOKEN_ID, {
        block: 601,
        from: TREASURY,
        to: USER_A,
        value: (10n ** 18n - 1n).toString(), // 1 token minus 1 wei
        kind: 'issue',
      });
      const draftsBelow = await runRules(env.DB, TOKEN_ID, [belowFloor], latestSnapshot, meta(), NOW);
      expect(draftsBelow.filter((d) => d.rule === 'R1')).toEqual([]);
    });

    describe('R1 calibration: R1_HISTORY_MIN_N=50, R1_FLOOR_MULTIPLIER=3n', () => {
      it('a routine 2x-median issuance on a 50-event mature history does not flag', async () => {
        // 50 historical mints: 25 @ 100 tokens, 25 @ 120 tokens -- historic max=120, so the floor
        // becomes R1_FLOOR_MULTIPLIER(3) x 120 = 360 tokens, well above the flat 1-token floor.
        for (let i = 0; i < 25; i++) {
          await seedEvent(TOKEN_ID, { block: 8000 + i, from: TREASURY, to: USER_A, value: TOKEN(100), kind: 'mint' });
        }
        for (let i = 0; i < 25; i++) {
          await seedEvent(TOKEN_ID, { block: 8100 + i, from: TREASURY, to: USER_A, value: TOKEN(120), kind: 'mint' });
        }
        // candidate = 240 tokens: 2x the historical max, routine for this token and below the 360-token
        // floor.
        const candidate = await seedEvent(TOKEN_ID, { block: 8300, from: TREASURY, to: USER_A, value: TOKEN(240), kind: 'mint' });

        const drafts = await runRules(env.DB, TOKEN_ID, [candidate], null, meta(), NOW);
        expect(drafts.filter((d) => d.rule === 'R1')).toEqual([]);
      });

      it('a 5x-max outlier on the same history flags', async () => {
        for (let i = 0; i < 25; i++) {
          await seedEvent(TOKEN_ID, { block: 8400 + i, from: TREASURY, to: USER_A, value: TOKEN(100), kind: 'mint' });
        }
        for (let i = 0; i < 25; i++) {
          await seedEvent(TOKEN_ID, { block: 8500 + i, from: TREASURY, to: USER_A, value: TOKEN(120), kind: 'mint' });
        }
        // candidate = 600 tokens: 5x the historical max (120) -- clears the 360-token floor AND,
        // once past it, the z-score (mean=110, std=10, z=(600-110)/10=49 >> R1_Z_THRESHOLD).
        const candidate = await seedEvent(TOKEN_ID, { block: 8700, from: TREASURY, to: USER_A, value: TOKEN(600), kind: 'mint' });

        const drafts = await runRules(env.DB, TOKEN_ID, [candidate], null, meta(), NOW);
        const r1 = drafts.filter((d) => d.rule === 'R1');
        expect(r1.length).toBe(1);
        expect(r1[0].magnitude).toBe(TOKEN(600));
      });

      it('below R1_HISTORY_MIN_N nothing flags regardless of size (sparse-path off)', async () => {
        // 49 historical mints at 40,000 tokens: with n>=R1_HISTORY_MIN_N the floor would be 3 x 40,000 = 120,000.
        // The 500,000-token candidate clears it, yet must not flag because n=49 < 50 makes r1Evaluate return
        // flagged:false before the floor is consulted. A candidate below the floor would not prove that.
        expect(R1_HISTORY_MIN_N).toBe(50); // pins the exact threshold this test's "49" relies on
        for (let i = 0; i < R1_HISTORY_MIN_N - 1; i++) {
          await seedEvent(TOKEN_ID, { block: 8800 + i, from: TREASURY, to: USER_A, value: TOKEN(40_000), kind: 'mint' });
        }
        const candidate = await seedEvent(TOKEN_ID, { block: 8900, from: TREASURY, to: USER_A, value: TOKEN(500_000), kind: 'mint' });

        const drafts = await runRules(env.DB, TOKEN_ID, [candidate], null, meta(), NOW);
        expect(drafts.filter((d) => d.rule === 'R1')).toEqual([]);
      });

      it('R1_FLOOR_MULTIPLIER is the documented starting-point constant', () => {
        expect(R1_FLOOR_MULTIPLIER).toBe(3n);
      });

      it('r1Evaluate (direct): a `history` array pushed onto between calls is tracked, never served a stale aggregate', () => {
        // No D1/runRules. r1AggregateCache is a WeakMap keyed by `history`'s object identity, so a caller
        // that mutates one array via `.push()` must still see an aggregate extended incrementally, not the
        // stale snapshot from its first call (the bug found in collector/scripts/replay-detectors.ts).
        const decimals = 18;
        const unit = 10n ** BigInt(decimals);
        const history: bigint[] = [];

        // 60 background candidates, all 100 tokens, the same order of magnitude as the outlier below.
        for (let i = 0; i < 60; i++) {
          const { flagged } = r1Evaluate(history, 100n * unit, decimals);
          if (i < R1_HISTORY_MIN_N) {
            expect(flagged).toBe(false); // sparse-path off below n=50, regardless of value
          }
          history.push(100n * unit); // evaluated first, appended after — mirrors both real callers
        }

        expect(history.length).toBe(60);
        // A correctly-maintained (non-frozen) aggregate over these 60 identical 100-token values
        // has mean=100, std=0, max=100 — a candidate AT that same value must not flag (z=0)...
        expect(r1Evaluate(history, 100n * unit, decimals).flagged).toBe(false);
        // ...but a 600-token outlier (6x the max, clears the 300-token floor, z=+-Infinity against zero
        // variance) does. A frozen aggregate stuck at n=0 would suppress it too (sparse path off).
        expect(r1Evaluate(history, 600n * unit, decimals).flagged).toBe(true);
      });
    });

    it('poison-pill: a large history plus hundreds of same-tick qualifying events completes quickly and flags only the outlier', async () => {
      // treasuries: [] isolates R1: the default meta() treasury would also feed R3's per-event D1 query.
      // Seeding is batched so the wall-clock measurement below reflects runRules, not D1 seeding.
      const isolatedMeta = meta({ treasuries: [] });

      // 300 identical background rows (value=10 tokens): a zero-variance population, so the one planted
      // outlier's leave-one-out z is +Infinity (the existing "std===0 flags" path).
      const BACKGROUND_N = 300;
      const NOISE_N = 200;
      const allStatements = [];
      const candidates: RuleEventInput[] = [];

      for (let i = 0; i < BACKGROUND_N; i++) {
        eventLogIndex += 1;
        const txHash = hash(`poison-bg-${i}`);
        allStatements.push(
          env.DB
            .prepare(
              `INSERT INTO events (token_id, block, block_hash, tx_hash, log_index, from_addr, to_addr, value, kind)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'issue')`
            )
            .bind(TOKEN_ID, 5000 + i, hash(`poison-bg-block-${i}`), txHash, eventLogIndex, TREASURY.toLowerCase(), USER_A.toLowerCase(), TOKEN(10))
        );
      }
      // The candidates this call examines: 200 more "same as background" events (they exercise the
      // once-per-kind precompute at scale and must not flag) plus exactly one outlier.
      for (let i = 0; i < NOISE_N; i++) {
        eventLogIndex += 1;
        const txHash = hash(`poison-noise-${i}`);
        const blockHash = hash(`poison-noise-block-${i}`);
        allStatements.push(
          env.DB
            .prepare(
              `INSERT INTO events (token_id, block, block_hash, tx_hash, log_index, from_addr, to_addr, value, kind)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'issue')`
            )
            .bind(TOKEN_ID, 6000 + i, blockHash, txHash, eventLogIndex, TREASURY.toLowerCase(), USER_A.toLowerCase(), TOKEN(10))
        );
        candidates.push({
          token_id: TOKEN_ID,
          block: 6000 + i,
          block_hash: blockHash,
          tx_hash: txHash,
          log_index: eventLogIndex,
          from_addr: TREASURY.toLowerCase(),
          to_addr: USER_A.toLowerCase(),
          value: TOKEN(10),
          kind: 'issue',
        });
      }
      for (let i = 0; i < allStatements.length; i += 100) {
        await env.DB.batch(allStatements.slice(i, i + 100));
      }

      const outlier = await seedEvent(TOKEN_ID, { block: 6300, from: TREASURY, to: USER_A, value: TOKEN(10_000), kind: 'issue' });
      candidates.push(outlier);

      const start = Date.now();
      const drafts = await runRules(env.DB, TOKEN_ID, candidates, null, isolatedMeta, NOW);
      const elapsedMs = Date.now() - start;

      const r1 = drafts.filter((d) => d.rule === 'R1');
      expect(r1).toHaveLength(1); // exactly the outlier — none of the 200 "same as background" noise candidates flag
      expect(r1[0].magnitude).toBe(TOKEN(10_000));

      // Performance guard: leave-one-out is O(1) per candidate after one O(~500-row) pass, so ~201 candidates
      // cost milliseconds plus one stats query and one batched insert. Re-filtering the history per
      // candidate (~100k iterations) is what once exceeded the Workers CPU limit (error 1102). The bound is
      // generous: it catches a regression to the quadratic shape, not an exact budget.
      expect(elapsedMs).toBeLessThan(3000);
    }, 60_000);

    it('floating-point cancellation: a uniform mature history plus one extreme outlier still flags, with the correct n', async () => {
      // 50 identical background values (n>=50 is needed, since a smaller history never flags) plus one
      // far-outlying candidate. This pins the catastrophic-cancellation case: a subtractive leave-one-out
      // form could give a tiny negative residual instead of 0, so Math.sqrt gave NaN. r1Evaluate computes
      // sumSqDev as a direct sum of squares (computeR1Aggregate), which cannot go negative.
      //
      // The explanation no longer carries z=/floor= fields ("${kind} size anomaly: value=... n=..."), so a
      // `not.toContain('NaN')` check would be vacuous. The exact match pins the reported population size
      // (n=50, the background excluding the candidate): a miscomputed aggregate would report a wrong n.
      for (let i = 0; i < 50; i++) {
        await seedEvent(TOKEN_ID, { block: 7000 + i, from: TREASURY, to: USER_A, value: TOKEN(10), kind: 'issue' });
      }
      const outlier = await seedEvent(TOKEN_ID, { block: 7300, from: TREASURY, to: USER_A, value: TOKEN(100_000), kind: 'issue' });

      const drafts = await runRules(env.DB, TOKEN_ID, [outlier], null, meta({ treasuries: [] }), NOW);
      const r1 = drafts.filter((d) => d.rule === 'R1');
      expect(r1).toHaveLength(1);
      expect(r1[0].magnitude).toBe(TOKEN(100_000));
      expect(r1[0].explanation).toBe(`issue size anomaly: value=${TOKEN(100_000)} n=50`);
    });
  });

  describe('R2 — mint/burn outside known treasuries', () => {
    it('flags a mint whose recipient is not a known treasury, and a burn whose source is not', async () => {
      const mintOutside = await seedEvent(TOKEN_ID, { block: 100, from: ZERO_ADDR, to: USER_A, value: TOKEN(5), kind: 'mint' });
      const burnOutside = await seedEvent(TOKEN_ID, { block: 101, from: USER_A, to: ZERO_ADDR, value: TOKEN(3), kind: 'burn' });

      const drafts = await runRules(env.DB, TOKEN_ID, [mintOutside, burnOutside], null, meta({ emission: 'treasury', treasuries: [TREASURY] }), NOW);
      const r2 = drafts.filter((d) => d.rule === 'R2');
      expect(r2.length).toBe(2);
      expect(r2.every((d) => d.state === 'needs_review')).toBe(true);
    });

    it('does not flag a mint into a treasury or a burn from a treasury', async () => {
      const mintIntoTreasury = await seedEvent(TOKEN_ID, { block: 100, from: ZERO_ADDR, to: TREASURY, value: TOKEN(5), kind: 'mint' });
      const burnFromTreasury = await seedEvent(TOKEN_ID, { block: 101, from: TREASURY, to: ZERO_ADDR, value: TOKEN(3), kind: 'burn' });

      const drafts = await runRules(env.DB, TOKEN_ID, [mintIntoTreasury, burnFromTreasury], null, meta({ emission: 'treasury', treasuries: [TREASURY] }), NOW);
      expect(drafts.filter((d) => d.rule === 'R2')).toEqual([]);
    });

    it("Robinhood's mint/burn contract (MINTER_ROLE + BURNER_ROLE since 2026-11-10) is not flagged: the SGOV/NVDA events of 11-18/19", async () => {
      // The six R2 reviews of 2026-11-18/19: mints into 0x23e5…34c8 and burns from it, on tokens whose
      // own treasury is the platform emission address.
      const MINT_BURN_CONTRACT = '0x23e56dfe325da9de90f6e2b1e6f3f5cff76e34c8';
      const mintIntoContract = await seedEvent(TOKEN_ID, { block: 100, from: ZERO_ADDR, to: MINT_BURN_CONTRACT, value: TOKEN(1), kind: 'mint' });
      const burnFromContract = await seedEvent(TOKEN_ID, { block: 101, from: MINT_BURN_CONTRACT, to: ZERO_ADDR, value: TOKEN(1), kind: 'burn' });

      const drafts = await runRules(env.DB, TOKEN_ID, [mintIntoContract, burnFromContract], null, meta({ emission: 'treasury', treasuries: [TREASURY] }), NOW);
      expect(drafts.filter((d) => d.rule === 'R2')).toEqual([]);
    });

    it("Robinhood's SGOV replicator contract (MINTER_ROLE + BURNER_ROLE since 2026-10-22) is not flagged: the SGOV mint of 11-23", async () => {
      // R2 review 11629 of 2026-11-23: a mint of 0.048726 SGOV into 0x1364…9c08 (block 121,310,159); its earlier
      // rounds (10-30, 11-02) minted into it and burned the same amount from it.
      const REPLICATOR = '0x13643b89b19245201b29d556edde5cf18f749c08';
      const mintIntoContract = await seedEvent(TOKEN_ID, { block: 100, from: ZERO_ADDR, to: REPLICATOR, value: TOKEN(1), kind: 'mint' });
      const burnFromContract = await seedEvent(TOKEN_ID, { block: 101, from: REPLICATOR, to: ZERO_ADDR, value: TOKEN(1), kind: 'burn' });

      const drafts = await runRules(env.DB, TOKEN_ID, [mintIntoContract, burnFromContract], null, meta({ emission: 'treasury', treasuries: [TREASURY] }), NOW);
      expect(drafts.filter((d) => d.rule === 'R2')).toEqual([]);
    });

    it('an unknown-emission token: a mint outside the platform emission set is flagged, a mint into it is not, a burn is not checked', async () => {
      const PLATFORM = '0xc5844fc781aefad2f2d9f8a8f0459eac8d50e616';
      const mintOutside = await seedEvent(TOKEN_ID, { block: 100, from: ZERO_ADDR, to: USER_A, value: TOKEN(5), kind: 'mint' });
      const mintPlatform = await seedEvent(TOKEN_ID, { block: 101, from: ZERO_ADDR, to: PLATFORM, value: TOKEN(5), kind: 'mint' });
      const burnOutside = await seedEvent(TOKEN_ID, { block: 102, from: USER_A, to: ZERO_ADDR, value: TOKEN(3), kind: 'burn' });

      const drafts = await runRules(env.DB, TOKEN_ID, [mintOutside, mintPlatform, burnOutside], null, meta({ emission: 'unknown', treasuries: [] }), NOW);
      const r2 = drafts.filter((d) => d.rule === 'R2');
      expect(r2.map((d) => d.explanation)).toEqual([`mint outside known emission set: to=${USER_A} value=${TOKEN(5)}`]);
    });

    it('ignores direct-mint tokens entirely', async () => {
      const mintOutside = await seedEvent(TOKEN_ID, { block: 100, from: ZERO_ADDR, to: USER_A, value: TOKEN(5), kind: 'mint' });

      const drafts = await runRules(env.DB, TOKEN_ID, [mintOutside], null, meta({ emission: 'direct-mint', treasuries: [] }), NOW);
      expect(drafts.filter((d) => d.rule === 'R2')).toEqual([]);
    });

    it('a second emission address in the treasury set is honored: a burn from either is not flagged, from an unknown address it is', async () => {
      // Before the emission/redemption role split, a burner address lived alongside the emission address in
      // treasury_addresses. R2's treasurySet check must still treat every entry as "known", not assume one.
      const SECOND_EMISSION = '0xffffffffffffffffffffffffffffffffffffffff';
      const burnFromSecondEmission = await seedEvent(TOKEN_ID, { block: 100, from: SECOND_EMISSION, to: ZERO_ADDR, value: TOKEN(4), kind: 'burn' });
      const burnFromElsewhere = await seedEvent(TOKEN_ID, { block: 101, from: USER_A, to: ZERO_ADDR, value: TOKEN(2), kind: 'burn' });

      const drafts = await runRules(
        env.DB,
        TOKEN_ID,
        [burnFromSecondEmission, burnFromElsewhere],
        null,
        meta({ emission: 'treasury', treasuries: [TREASURY, SECOND_EMISSION] }),
        NOW
      );
      const r2 = drafts.filter((d) => d.rule === 'R2');
      expect(r2.length).toBe(1);
      expect(r2[0].explanation).toMatch(new RegExp(`from=${USER_A}`));
    });

    describe('separate emission/redemption roles', () => {
      const REDEMPTION = '0xffffffffffffffffffffffffffffffffffffffff';

      it('a burn from the known redemption address is not flagged (OK from emission or redemption)', async () => {
        const burnFromRedemption = await seedEvent(TOKEN_ID, { block: 100, from: REDEMPTION, to: ZERO_ADDR, value: TOKEN(4), kind: 'burn' });

        const drafts = await runRules(
          env.DB,
          TOKEN_ID,
          [burnFromRedemption],
          null,
          meta({ emission: 'treasury', treasuries: [TREASURY], redemptions: [REDEMPTION] }),
          NOW
        );
        expect(drafts.filter((d) => d.rule === 'R2')).toEqual([]);
      });

      it('a burn from neither emission nor redemption is still flagged', async () => {
        const burnOutside = await seedEvent(TOKEN_ID, { block: 100, from: USER_A, to: ZERO_ADDR, value: TOKEN(4), kind: 'burn' });

        const drafts = await runRules(
          env.DB,
          TOKEN_ID,
          [burnOutside],
          null,
          meta({ emission: 'treasury', treasuries: [TREASURY], redemptions: [REDEMPTION] }),
          NOW
        );
        expect(drafts.filter((d) => d.rule === 'R2').length).toBe(1);
      });

      it('a mint to the known redemption address is still flagged (a mint is OK only to emission)', async () => {
        const mintToRedemption = await seedEvent(TOKEN_ID, { block: 100, from: ZERO_ADDR, to: REDEMPTION, value: TOKEN(4), kind: 'mint' });

        const drafts = await runRules(
          env.DB,
          TOKEN_ID,
          [mintToRedemption],
          null,
          meta({ emission: 'treasury', treasuries: [TREASURY], redemptions: [REDEMPTION] }),
          NOW
        );
        const r2 = drafts.filter((d) => d.rule === 'R2');
        expect(r2.length).toBe(1);
        expect(r2[0].explanation).toMatch(/emission/);
      });

      it('explanations name the role (emission/redemption), not generic "treasuries" wording', async () => {
        const mintOutside = await seedEvent(TOKEN_ID, { block: 100, from: ZERO_ADDR, to: USER_A, value: TOKEN(5), kind: 'mint' });
        const burnOutside = await seedEvent(TOKEN_ID, { block: 101, from: USER_A, to: ZERO_ADDR, value: TOKEN(3), kind: 'burn' });

        const drafts = await runRules(
          env.DB,
          TOKEN_ID,
          [mintOutside, burnOutside],
          null,
          meta({ emission: 'treasury', treasuries: [TREASURY], redemptions: [REDEMPTION] }),
          NOW
        );
        const r2 = drafts.filter((d) => d.rule === 'R2');
        expect(r2.length).toBe(2);
        expect(r2.find((d) => d.explanation.includes('mint'))!.explanation).toMatch(/outside known emission set/);
        expect(r2.find((d) => d.explanation.includes('burn'))!.explanation).toMatch(/outside known emission\/redemption set/);
      });

      it('redemptions defaults to none when omitted from tokenMeta, so a burn from a redeemer elsewhere is flagged here', async () => {
        const burnFromWouldBeRedemption = await seedEvent(TOKEN_ID, { block: 100, from: REDEMPTION, to: ZERO_ADDR, value: TOKEN(4), kind: 'burn' });

        const drafts = await runRules(
          env.DB,
          TOKEN_ID,
          [burnFromWouldBeRedemption],
          null,
          meta({ emission: 'treasury', treasuries: [TREASURY] }), // no redemptions field at all
          NOW
        );
        expect(drafts.filter((d) => d.rule === 'R2').length).toBe(1);
      });
    });

    describe('platform-wide address sets consulted for every token', () => {
      const [PLATFORM_TREASURY] = PLATFORM_TREASURY_ADDRESSES;
      const [PLATFORM_REDEMPTION] = PLATFORM_REDEMPTION_ADDRESSES;

      it('a burn from the platform redemption address is not flagged although this token has not attributed it (redemptions: [])', async () => {
        const burnFromPlatformRedemption = await seedEvent(TOKEN_ID, { block: 100, from: PLATFORM_REDEMPTION, to: ZERO_ADDR, value: TOKEN(4), kind: 'burn' });

        const drafts = await runRules(
          env.DB,
          TOKEN_ID,
          [burnFromPlatformRedemption],
          null,
          meta({ emission: 'treasury', treasuries: [TREASURY], redemptions: [] }), // NOT individually attributed
          NOW
        );
        expect(drafts.filter((d) => d.rule === 'R2')).toEqual([]);
      });

      it('a mint into the PLATFORM treasury address is NOT flagged even though this token\'s OWN treasuries array does not (yet) list it', async () => {
        const mintIntoPlatformTreasury = await seedEvent(TOKEN_ID, { block: 100, from: ZERO_ADDR, to: PLATFORM_TREASURY, value: TOKEN(5), kind: 'mint' });

        const drafts = await runRules(
          env.DB,
          TOKEN_ID,
          [mintIntoPlatformTreasury],
          null,
          meta({ emission: 'treasury', treasuries: [TREASURY] }), // this token's own treasury is a DIFFERENT address
          NOW
        );
        expect(drafts.filter((d) => d.rule === 'R2')).toEqual([]);
      });

      it('a mint/burn touching no platform or per-token address is still flagged', async () => {
        const mintOutside = await seedEvent(TOKEN_ID, { block: 100, from: ZERO_ADDR, to: USER_A, value: TOKEN(5), kind: 'mint' });
        const burnOutside = await seedEvent(TOKEN_ID, { block: 101, from: USER_A, to: ZERO_ADDR, value: TOKEN(3), kind: 'burn' });

        const drafts = await runRules(env.DB, TOKEN_ID, [mintOutside, burnOutside], null, meta({ emission: 'treasury', treasuries: [TREASURY] }), NOW);
        expect(drafts.filter((d) => d.rule === 'R2').length).toBe(2);
      });
    });
  });

  describe('R3 — treasury outflow to a never-seen address', () => {
    it('does not flag an outflow to an address the events table has already seen', async () => {
      // USER_A has appeared before (an unrelated prior transfer), so it is "seen".
      await seedEvent(TOKEN_ID, { block: 50, from: USER_B, to: USER_A, value: TOKEN(1), kind: 'transfer' });
      const outflow = await seedEvent(TOKEN_ID, { block: 100, from: TREASURY, to: USER_A, value: TOKEN(20), kind: 'issue' });

      const drafts = await runRules(env.DB, TOKEN_ID, [outflow], null, meta(), NOW);
      expect(drafts.filter((d) => d.rule === 'R3')).toEqual([]);
    });

    it('flags an outflow to a never-seen address above the floor', async () => {
      const outflow = await seedEvent(TOKEN_ID, { block: 100, from: TREASURY, to: USER_C, value: TOKEN(20), kind: 'issue' });

      const drafts = await runRules(env.DB, TOKEN_ID, [outflow], null, meta(), NOW);
      const r3 = drafts.filter((d) => d.rule === 'R3');
      expect(r3.length).toBe(1);
      expect(r3[0].state).toBe('detected');
      expect(r3[0].magnitude).toBe(TOKEN(20));
    });

    it('does not flag an outflow to a never-seen address below the floor (10x the R1 floor)', async () => {
      const outflow = await seedEvent(TOKEN_ID, { block: 100, from: TREASURY, to: USER_D, value: TOKEN(5), kind: 'issue' });

      const drafts = await runRules(env.DB, TOKEN_ID, [outflow], null, meta(), NOW);
      expect(drafts.filter((d) => d.rule === 'R3')).toEqual([]);
    });

    it('two-hop same-tick (drain then forward): a later same-tick event touching the fresh address does not suppress the first outflow flag', async () => {
      // Both legs land in the same tick and are both persisted and passed in newEvents by the time R3 runs.
      // hop1 is the first sighting of USER_C; hop2 is a strictly later event (higher block, log_index) that
      // also touches USER_C.
      const hop1 = await seedEvent(TOKEN_ID, { block: 500, from: TREASURY, to: USER_C, value: TOKEN(20), kind: 'issue' });
      const hop2 = await seedEvent(TOKEN_ID, { block: 501, from: USER_C, to: USER_B, value: TOKEN(20), kind: 'transfer' });

      const drafts = await runRules(env.DB, TOKEN_ID, [hop1, hop2], null, meta(), NOW);
      const r3 = drafts.filter((d) => d.rule === 'R3');
      expect(r3.length).toBe(1);
      expect(r3[0].window_from_block).toBe(500);
      expect(r3[0].window_to_block).toBe(500);
      expect(r3[0].magnitude).toBe(TOKEN(20));
    });

    it('R3_MAX_EVENTS_PER_TICK: only the first N qualifying outflows (block order) get the D1 "never-seen" query; a candidate past the cap is not flagged', async () => {
      // R3_MAX_EVENTS_PER_TICK = 50: 50 qualifying filler outflows (each to its own never-seen address, so
      // each queries D1) at the earliest blocks, then one more never-seen outflow past the cap.
      const events: RuleEventInput[] = [];
      for (let i = 0; i < 50; i++) {
        const fillerAddr = `0x${(3000 + i).toString(16).padStart(40, '0')}`;
        events.push(await seedEvent(TOKEN_ID, { block: 100 + i, from: TREASURY, to: fillerAddr, value: TOKEN(20), kind: 'issue' }));
      }
      const pastCap = await seedEvent(TOKEN_ID, { block: 200, from: TREASURY, to: USER_C, value: TOKEN(20), kind: 'issue' });
      events.push(pastCap);

      const drafts = await runRules(env.DB, TOKEN_ID, events, null, meta(), NOW);
      const r3 = drafts.filter((d) => d.rule === 'R3');
      expect(r3.length).toBe(50); // every filler flagged (each address genuinely never-seen)
      expect(r3.some((d) => d.explanation.includes(USER_C))).toBe(false); // the 51st, past the cap, was never evaluated
    }, 60_000);

    it('R3_MAX_EVENTS_PER_TICK: a candidate within the cap (earliest by block) still flags', async () => {
      const outflow = await seedEvent(TOKEN_ID, { block: 100, from: TREASURY, to: USER_C, value: TOKEN(20), kind: 'issue' });
      const events: RuleEventInput[] = [outflow];
      for (let i = 0; i < 50; i++) {
        const fillerAddr = `0x${(4000 + i).toString(16).padStart(40, '0')}`;
        events.push(await seedEvent(TOKEN_ID, { block: 200 + i, from: TREASURY, to: fillerAddr, value: TOKEN(20), kind: 'issue' }));
      }

      const drafts = await runRules(env.DB, TOKEN_ID, events, null, meta(), NOW);
      const r3 = drafts.filter((d) => d.rule === 'R3');
      expect(r3.some((d) => d.explanation.includes(USER_C))).toBe(true);
    }, 60_000);
  });

  describe('R4 — multiplier decrease between consecutive snapshots', () => {
    it('a decrease fires needs_review with the delta magnitude', async () => {
      await seedSnapshot(TOKEN_ID, 100, TOKEN(2), true);
      await seedSnapshot(TOKEN_ID, 200, TOKEN(1), false);

      const drafts = await runRules(env.DB, TOKEN_ID, [], null, meta({ emission: 'unknown', treasuries: [] }), NOW);
      const r4 = drafts.filter((d) => d.rule === 'R4');
      expect(r4.length).toBe(1);
      expect(r4[0].state).toBe('needs_review');
      expect(r4[0].magnitude).toBe(TOKEN(1));
      expect(r4[0].window_from_block).toBe(100);
      expect(r4[0].window_to_block).toBe(200);
    });

    it('an increase does not fire', async () => {
      await seedSnapshot(TOKEN_ID, 100, TOKEN(1), true);
      await seedSnapshot(TOKEN_ID, 200, TOKEN(2), false);

      const drafts = await runRules(env.DB, TOKEN_ID, [], null, meta({ emission: 'unknown', treasuries: [] }), NOW);
      expect(drafts.filter((d) => d.rule === 'R4')).toEqual([]);
    });

    it('a NULL multiplier on either snapshot is skipped, not flagged', async () => {
      await seedSnapshot(TOKEN_ID, 100, TOKEN(2), true);
      await seedSnapshot(TOKEN_ID, 200, null, false);

      const drafts = await runRules(env.DB, TOKEN_ID, [], null, meta({ emission: 'unknown', treasuries: [] }), NOW);
      expect(drafts.filter((d) => d.rule === 'R4')).toEqual([]);
    });

    it('does not re-flag the same snapshot pair on a subsequent call (dedup by window)', async () => {
      await seedSnapshot(TOKEN_ID, 100, TOKEN(2), true);
      await seedSnapshot(TOKEN_ID, 200, TOKEN(1), false);

      const drafts1 = await runRules(env.DB, TOKEN_ID, [], null, meta({ emission: 'unknown', treasuries: [] }), NOW);
      expect(drafts1.filter((d) => d.rule === 'R4').length).toBe(1);

      // The snapshot pair is unchanged (still the two most recent same-era snapshots), so no re-flag.
      const drafts2 = await runRules(env.DB, TOKEN_ID, [], null, meta({ emission: 'unknown', treasuries: [] }), NOW);
      expect(drafts2.filter((d) => d.rule === 'R4')).toEqual([]);

      const rows = await anomalyRows();
      expect(rows.filter((r) => r.rule === 'R4').length).toBe(1);
    });
  });

  describe('R5 — treasury-candidate: >=3 mints to one address within 7 days of blocks, unknown-emission only', () => {
    it('counts distinct events and flags once the 3rd qualifying mint lands, with the exact registry-issue explanation', async () => {
      await seedEvent(TOKEN_ID, { block: 1000, from: ZERO_ADDR, to: USER_A, value: TOKEN(1), kind: 'mint' });
      await seedEvent(TOKEN_ID, { block: 2000, from: ZERO_ADDR, to: USER_A, value: TOKEN(1), kind: 'mint' });
      const third = await seedEvent(TOKEN_ID, { block: 3000, from: ZERO_ADDR, to: USER_A, value: TOKEN(1), kind: 'mint' });

      const drafts = await runRules(env.DB, TOKEN_ID, [third], null, meta({ emission: 'unknown', treasuries: [] }), NOW);
      const r5 = drafts.filter((d) => d.rule === 'R5');
      expect(r5.length).toBe(1);
      expect(r5[0].state).toBe('needs_review');
      expect(r5[0].magnitude).toBe('3');
      expect(r5[0].explanation).toBe(`treasury candidate ${USER_A.toLowerCase()} — registry issue, not public anomaly`);
    });

    it('does not flag below the 3-mint threshold', async () => {
      await seedEvent(TOKEN_ID, { block: 1000, from: ZERO_ADDR, to: USER_A, value: TOKEN(1), kind: 'mint' });
      const second = await seedEvent(TOKEN_ID, { block: 2000, from: ZERO_ADDR, to: USER_A, value: TOKEN(1), kind: 'mint' });

      const drafts = await runRules(env.DB, TOKEN_ID, [second], null, meta({ emission: 'unknown', treasuries: [] }), NOW);
      expect(drafts.filter((d) => d.rule === 'R5')).toEqual([]);
    });

    it('a mint outside the 7-day block window does not count toward the threshold', async () => {
      // Way outside the ~5,985,000-block window relative to the candidate.
      await seedEvent(TOKEN_ID, { block: 1, from: ZERO_ADDR, to: USER_A, value: TOKEN(1), kind: 'mint' });
      await seedEvent(TOKEN_ID, { block: 5_990_000, from: ZERO_ADDR, to: USER_A, value: TOKEN(1), kind: 'mint' });
      const candidate = await seedEvent(TOKEN_ID, { block: 6_990_000, from: ZERO_ADDR, to: USER_A, value: TOKEN(1), kind: 'mint' });

      const drafts = await runRules(env.DB, TOKEN_ID, [candidate], null, meta({ emission: 'unknown', treasuries: [] }), NOW);
      // Only 2 of the 3 historical mints (5,990,000 and the candidate itself) fall inside the
      // window ending at the candidate's block -- below the threshold, so no flag despite 3
      // mints existing in the token's full history.
      expect(drafts.filter((d) => d.rule === 'R5')).toEqual([]);
    });

    it("does not flag a platform emission address (it is already in every token's emission set), but still flags any other address in the same tick", async () => {
      // TTEQ on 2026-11-20: its mints went to Robinhood's emission address 0xc584…e616, which R5 raised as a
      // "treasury candidate" although classify() and the detectors already treat it as one (the third such
      // review, after SATS/BND/ZETA and ANT).
      const platform = PLATFORM_TREASURY_ADDRESSES[1];
      await seedEvent(TOKEN_ID, { block: 1000, from: ZERO_ADDR, to: platform, value: TOKEN(1), kind: 'mint' });
      await seedEvent(TOKEN_ID, { block: 2000, from: ZERO_ADDR, to: platform, value: TOKEN(1), kind: 'mint' });
      const third = await seedEvent(TOKEN_ID, { block: 3000, from: ZERO_ADDR, to: platform, value: TOKEN(1), kind: 'mint' });
      await seedEvent(TOKEN_ID, { block: 1100, from: ZERO_ADDR, to: USER_A, value: TOKEN(1), kind: 'mint' });
      await seedEvent(TOKEN_ID, { block: 2100, from: ZERO_ADDR, to: USER_A, value: TOKEN(1), kind: 'mint' });
      const userThird = await seedEvent(TOKEN_ID, { block: 3100, from: ZERO_ADDR, to: USER_A, value: TOKEN(1), kind: 'mint' });

      const drafts = await runRules(env.DB, TOKEN_ID, [third, userThird], null, meta({ emission: 'unknown', treasuries: [] }), NOW);
      const r5 = drafts.filter((d) => d.rule === 'R5');
      expect(r5.map((d) => d.explanation)).toEqual([`treasury candidate ${USER_A.toLowerCase()} — registry issue, not public anomaly`]);
    });

    it('ignores treasury-emission tokens entirely (mirrors R2s emission gate)', async () => {
      await seedEvent(TOKEN_ID, { block: 1000, from: ZERO_ADDR, to: USER_A, value: TOKEN(1), kind: 'mint' });
      await seedEvent(TOKEN_ID, { block: 2000, from: ZERO_ADDR, to: USER_A, value: TOKEN(1), kind: 'mint' });
      const third = await seedEvent(TOKEN_ID, { block: 3000, from: ZERO_ADDR, to: USER_A, value: TOKEN(1), kind: 'mint' });

      const drafts = await runRules(env.DB, TOKEN_ID, [third], null, meta({ emission: 'treasury', treasuries: [TREASURY] }), NOW);
      expect(drafts.filter((d) => d.rule === 'R5')).toEqual([]);
    });

    it('a duplicated newEvents entry (same tx_hash/log_index) is deduped, not double-counted or double-flagged', async () => {
      await seedEvent(TOKEN_ID, { block: 1000, from: ZERO_ADDR, to: USER_A, value: TOKEN(1), kind: 'mint' });
      await seedEvent(TOKEN_ID, { block: 2000, from: ZERO_ADDR, to: USER_A, value: TOKEN(1), kind: 'mint' });
      const third = await seedEvent(TOKEN_ID, { block: 3000, from: ZERO_ADDR, to: USER_A, value: TOKEN(1), kind: 'mint' });

      const drafts = await runRules(env.DB, TOKEN_ID, [third, third], null, meta({ emission: 'unknown', treasuries: [] }), NOW);
      expect(drafts.filter((d) => d.rule === 'R5').length).toBe(1);

      const rows = await anomalyRows();
      expect(rows.filter((r) => r.rule === 'R5').length).toBe(1);
    });

    it('three qualifying mints to one address in one call yields exactly one row; a second call yields zero new rows', async () => {
      const first = await seedEvent(TOKEN_ID, { block: 1000, from: ZERO_ADDR, to: USER_A, value: TOKEN(1), kind: 'mint' });
      const second = await seedEvent(TOKEN_ID, { block: 2000, from: ZERO_ADDR, to: USER_A, value: TOKEN(1), kind: 'mint' });
      const third = await seedEvent(TOKEN_ID, { block: 3000, from: ZERO_ADDR, to: USER_A, value: TOKEN(1), kind: 'mint' });

      const drafts1 = await runRules(env.DB, TOKEN_ID, [first, second, third], null, meta({ emission: 'unknown', treasuries: [] }), NOW);
      expect(drafts1.filter((d) => d.rule === 'R5').length).toBe(1);

      // Same address and mints, as if a later tick re-evaluated the window: the signal fired once already.
      const drafts2 = await runRules(env.DB, TOKEN_ID, [first, second, third], null, meta({ emission: 'unknown', treasuries: [] }), NOW);
      expect(drafts2.filter((d) => d.rule === 'R5')).toEqual([]);

      const rows = await anomalyRows();
      expect(rows.filter((r) => r.rule === 'R5').length).toBe(1);
    });

    // 360 mints written one by one: ~15 s alone, but 36-46 s inside the full suite's parallel load,
    // past the global 30 s testTimeout. Its own limit keeps a slow machine from failing it.
    it('more than 100 distinct recipients, all flagged: the IN lists stay within the D1 bound-parameter cap', async () => {
      const candidates: RuleEventInput[] = [];
      for (let i = 0; i < 120; i++) {
        const addr = `0x${(5000 + i).toString(16).padStart(40, '0')}`;
        for (let j = 0; j < 3; j++) {
          candidates.push(await seedEvent(TOKEN_ID, { block: 100 + i * 3 + j, from: ZERO_ADDR, to: addr, value: TOKEN(1), kind: 'mint' }));
        }
      }
      // R1-R4 drafts of the same token must survive an R5 that has this many addresses to look up.
      const m = meta({ emission: 'unknown', treasuries: [] });
      const drafts = await runRules(env.DB, TOKEN_ID, candidates, null, m, NOW);
      expect(drafts.filter((d) => d.rule === 'R5')).toHaveLength(120);

      const again = await runRules(env.DB, TOKEN_ID, candidates, null, m, NOW);
      expect(again.filter((d) => d.rule === 'R5')).toEqual([]);
    }, 90_000);

    it('no per-tick cap: a 3-mint treasury candidate still flags alongside 60 single-mint filler addresses ordered after it', async () => {
      // R5 once ran one D1 count query per qualifying mint, capped at 50, so this candidate's 3 mints
      // (ordered after 60 filler mints) never got counted, and the dirty-queue watermark advanced anyway, so
      // it was never re-examined. The aggregate query (GROUP BY to_addr) has no per-event limit.
      const candidates: RuleEventInput[] = [];
      for (let i = 0; i < 60; i++) {
        const fillerAddr = `0x${(1000 + i).toString(16).padStart(40, '0')}`;
        candidates.push(await seedEvent(TOKEN_ID, { block: 100 + i, from: ZERO_ADDR, to: fillerAddr, value: TOKEN(1), kind: 'mint' }));
      }
      for (let i = 0; i < 3; i++) {
        candidates.push(await seedEvent(TOKEN_ID, { block: 300 + i, from: ZERO_ADDR, to: USER_A, value: TOKEN(1), kind: 'mint' }));
      }

      const drafts = await runRules(env.DB, TOKEN_ID, candidates, null, meta({ emission: 'unknown', treasuries: [] }), NOW);
      const r5 = drafts.filter((d) => d.rule === 'R5');
      expect(r5).toHaveLength(1);
      expect(r5[0].explanation).toBe(`treasury candidate ${USER_A.toLowerCase()} — registry issue, not public anomaly`);
      // 63 sequential seedEvent D1 round trips clear the default 5s alone but not under full-suite load, so the
      // timeout is explicit (as in ingest-dirty.test.ts). runRules itself costs one aggregate and one dedupe query.
    }, 60_000);

    it('address order within the call does not matter: the candidate still flags when its mints come first', async () => {
      const candidates: RuleEventInput[] = [];
      for (let i = 0; i < 3; i++) {
        candidates.push(await seedEvent(TOKEN_ID, { block: 100 + i, from: ZERO_ADDR, to: USER_A, value: TOKEN(1), kind: 'mint' }));
      }
      for (let i = 0; i < 60; i++) {
        const fillerAddr = `0x${(2000 + i).toString(16).padStart(40, '0')}`;
        candidates.push(await seedEvent(TOKEN_ID, { block: 200 + i, from: ZERO_ADDR, to: fillerAddr, value: TOKEN(1), kind: 'mint' }));
      }

      const drafts = await runRules(env.DB, TOKEN_ID, candidates, null, meta({ emission: 'unknown', treasuries: [] }), NOW);
      expect(drafts.filter((d) => d.rule === 'R5')).toHaveLength(1);
    }, 60_000);
  });

  describe('lifecycle: rows are born detected/needs_review per rule, never confirmed/published', () => {
    it('multiple rules firing in one call each land with the correct rule/state pair and no other state ever appears', async () => {
      // R2 fires on this event, plus R4 via snapshots. R1 does not (n=0 < R1_HISTORY_MIN_N); this test
      // asserts on R2/R4 and on internal consistency, never on a specific rule count.
      await seedSnapshot(TOKEN_ID, 100, TOKEN(2), true);
      await seedSnapshot(TOKEN_ID, 200, TOKEN(1), false);
      const mintOutside = await seedEvent(TOKEN_ID, { block: 250, from: ZERO_ADDR, to: USER_A, value: TOKEN(2), kind: 'mint' });

      const drafts = await runRules(env.DB, TOKEN_ID, [mintOutside], null, meta({ emission: 'treasury', treasuries: [TREASURY] }), NOW);

      const byRule = new Map(drafts.map((d) => [d.rule, d.state]));
      expect(byRule.get('R2')).toBe('needs_review');
      expect(byRule.get('R4')).toBe('needs_review');
      for (const d of drafts) {
        expect(['detected', 'needs_review']).toContain(d.state);
      }

      const rows = await anomalyRows();
      expect(rows.length).toBe(drafts.length);
      for (const r of rows) {
        expect(['detected', 'needs_review']).toContain(r.state);
        expect(r.token_id).toBe(TOKEN_ID);
        expect(r.opened_at).toBe(NOW);
      }
    });
  });
});

describe('mintOutsideEmission (R2 and the Minters history pass share it)', () => {
  const meta = { emission: 'treasury', treasuries: ['0x00000000000000000000000000000000000000AA'] };
  it('a platform treasury is inside the emission set', () => {
    expect(mintOutsideEmission('0xcfaece2151502da2a21d47234ae1f08618a60a94', meta)).toBe(false);
  });
  it("the token's own treasury is inside, in any case", () => {
    expect(mintOutsideEmission('0x00000000000000000000000000000000000000aa', meta)).toBe(false);
  });
  it('any other address is outside', () => {
    expect(mintOutsideEmission('0x00000000000000000000000000000000000000ee', meta)).toBe(true);
  });
  it('an unknown-emission token is checked against the platform emission set', () => {
    const unknown = { emission: 'unknown', treasuries: [] };
    expect(mintOutsideEmission('0xc5844fc781aefad2f2d9f8a8f0459eac8d50e616', unknown)).toBe(false);
    expect(mintOutsideEmission('0x00000000000000000000000000000000000000ee', unknown)).toBe(true);
  });
  it("Robinhood's SGOV replicator contract (MINTER_ROLE + BURNER_ROLE since 2026-10-22) is inside the platform emission set", () => {
    expect(mintOutsideEmission('0x13643b89b19245201b29d556edde5cf18f749c08', meta)).toBe(false);
    expect(mintOutsideEmission('0x13643B89B19245201b29d556EDDE5cf18F749C08', { emission: 'unknown', treasuries: [] })).toBe(false);
  });
  it("Robinhood's mint/burn contract is inside the platform emission set, for a treasury and an unknown token", () => {
    expect(mintOutsideEmission('0x23e56dfe325da9de90f6e2b1e6f3f5cff76e34c8', meta)).toBe(false);
    expect(mintOutsideEmission('0x23E56dfe325DA9De90F6e2B1e6F3f5CFf76e34C8', { emission: 'unknown', treasuries: [] })).toBe(false);
  });
  it('a direct-mint token cannot be checked', () => {
    expect(mintOutsideEmission('0x13643b89b19245201b29d556edde5cf18f749c08', { emission: 'direct-mint', treasuries: [] })).toBeNull();
  });
});
