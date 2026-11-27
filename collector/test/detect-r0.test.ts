import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';
import { runR0, loadLatestSnapshotRows, r0WindowEventsStatement } from '../src/detect-r0.js';

const TOKEN_ADDR = '0x1111111111111111111111111111111111111111';
const TREASURY = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const TREASURY_2 = '0xdddddddddddddddddddddddddddddddddddddddd';
const USER_A = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const USER_B = '0xcccccccccccccccccccccccccccccccccccccccc'.slice(0, 42);
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const TOKEN_ID = 1;
const NOW = '2026-09-02T12:00:00.000Z';
// Every test's blocks stay under this; used where the ingest cursor should fully cover the window.
const COVERING_CURSOR = 999_999;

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

interface SnapshotSeed {
  block: number;
  treasuryBalance: string | null;
  totalSupply: string;
  uiMultiplier?: string | null;
  isBaseline?: boolean;
  ts?: string;
}

async function seedSnapshot(tokenId: number, s: SnapshotSeed) {
  await env.DB.prepare(
    `INSERT INTO balance_snapshots
       (token_id, ts, block, block_hash, treasury_balance, total_supply, ui_multiplier, is_baseline, finalized)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`
  )
    .bind(
      tokenId,
      s.ts ?? NOW,
      s.block,
      hash(`block${s.block}`),
      s.treasuryBalance,
      s.totalSupply,
      s.uiMultiplier ?? null,
      s.isBaseline ? 1 : 0
    )
    .run();
}

let eventLogIndex = 0;

interface EventSeed {
  block: number;
  from: string;
  to: string;
  value: string;
  kind?: string;
}

async function seedEvent(tokenId: number, e: EventSeed) {
  eventLogIndex += 1;
  await env.DB.prepare(
    `INSERT INTO events (token_id, block, block_hash, tx_hash, log_index, from_addr, to_addr, value, kind)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      tokenId,
      e.block,
      hash(`block${e.block}`),
      hash(`tx${eventLogIndex}`),
      eventLogIndex,
      e.from.toLowerCase(),
      e.to.toLowerCase(),
      e.value,
      e.kind ?? 'transfer'
    )
    .run();
}

async function incidentRows() {
  return ((await env.DB.prepare('SELECT * FROM integrity_incidents ORDER BY id').all()).results ?? []) as any[];
}

async function anomalyRows() {
  return ((await env.DB.prepare('SELECT * FROM anomalies ORDER BY id').all()).results ?? []) as any[];
}

describe('runR0', () => {
  beforeEach(async () => {
    await resetDb();
    eventLogIndex = 0;
    await seedToken(TOKEN_ID, TOKEN_ADDR, [TREASURY]);
  });

  it('fewer than 2 snapshots -> ok, touches nothing', async () => {
    await seedSnapshot(TOKEN_ID, { block: 100, treasuryBalance: '500', totalSupply: '1000', isBaseline: true });

    const result = await runR0(env.DB, TOKEN_ID, [TREASURY], NOW, COVERING_CURSOR);
    expect(result).toBe('ok');
    expect(await incidentRows()).toEqual([]);
    expect(await anomalyRows()).toEqual([]);
  });

  it('no snapshots at all -> ok', async () => {
    const result = await runR0(env.DB, TOKEN_ID, [TREASURY], NOW, COVERING_CURSOR);
    expect(result).toBe('ok');
  });

  it('clean interval with no events is ok', async () => {
    await seedSnapshot(TOKEN_ID, { block: 100, treasuryBalance: '500', totalSupply: '1000', isBaseline: true });
    await seedSnapshot(TOKEN_ID, { block: 200, treasuryBalance: '500', totalSupply: '1000' });

    const result = await runR0(env.DB, TOKEN_ID, [TREASURY], NOW, COVERING_CURSOR);
    expect(result).toBe('ok');
    expect(await incidentRows()).toEqual([]);
    expect(await anomalyRows()).toEqual([]);
  });

  it('a ledger-matching treasury delta is ok', async () => {
    await seedSnapshot(TOKEN_ID, { block: 100, treasuryBalance: '500', totalSupply: '1000', isBaseline: true });
    // mint 100 -> treasury: total_supply +100, treasury +100
    await seedEvent(TOKEN_ID, { block: 150, from: ZERO_ADDR, to: TREASURY, value: '100', kind: 'transfer' }); // mislabeled kind — R0 must re-derive from addresses, not trust it
    // issue 30 from treasury -> user: treasury -30
    await seedEvent(TOKEN_ID, { block: 180, from: TREASURY, to: USER_A, value: '30', kind: 'transfer' });
    await seedSnapshot(TOKEN_ID, { block: 200, treasuryBalance: '570', totalSupply: '1100' });

    const result = await runR0(env.DB, TOKEN_ID, [TREASURY], NOW, COVERING_CURSOR);
    expect(result).toBe('ok');
    expect(await incidentRows()).toEqual([]);
    expect(await anomalyRows()).toEqual([]);
  });

  it('a missing event opens an r0a_divergence with the exact delta and both blocks', async () => {
    await seedSnapshot(TOKEN_ID, { block: 100, treasuryBalance: '500', totalSupply: '1000', isBaseline: true });
    // Only the mint is recorded; the issue (treasury -> user, 30) went missing from the ledger.
    await seedEvent(TOKEN_ID, { block: 150, from: ZERO_ADDR, to: TREASURY, value: '100', kind: 'mint' });
    // Snapshot still reflects both real on-chain movements: treasury 500+100-30=570, supply 1000+100=1100.
    await seedSnapshot(TOKEN_ID, { block: 200, treasuryBalance: '570', totalSupply: '1100' });

    const result = await runR0(env.DB, TOKEN_ID, [TREASURY], NOW, COVERING_CURSOR);
    expect(result).toBe('incident');

    const incidents = await incidentRows();
    expect(incidents.length).toBe(1);
    expect(incidents[0].type).toBe('r0a_divergence');
    expect(incidents[0].opened_at).toBe(NOW);
    expect(incidents[0].details).toMatch(/snapshot_delta=70/);
    expect(incidents[0].details).toMatch(/ledger_delta=100/);
    expect(incidents[0].details).toMatch(/b1_block=100/);
    expect(incidents[0].details).toMatch(/b2_block=200/);
    expect(await anomalyRows()).toEqual([]);
  });

  it('a missing event affecting only total supply opens an r0b_divergence', async () => {
    await seedSnapshot(TOKEN_ID, { block: 100, treasuryBalance: '500', totalSupply: '1000', isBaseline: true });
    // A mint straight to a user (not the treasury) is recorded...
    await seedEvent(TOKEN_ID, { block: 150, from: ZERO_ADDR, to: USER_A, value: '40', kind: 'mint' });
    // ...but the snapshot shows total_supply grew by 90, not 40 (a second mint went missing from the ledger).
    // Treasury balance is untouched by either mint, so R0(a) matches; only R0(b) diverges.
    await seedSnapshot(TOKEN_ID, { block: 200, treasuryBalance: '500', totalSupply: '1090' });

    const result = await runR0(env.DB, TOKEN_ID, [TREASURY], NOW, COVERING_CURSOR);
    expect(result).toBe('incident');

    const incidents = await incidentRows();
    expect(incidents.length).toBe(1);
    expect(incidents[0].type).toBe('r0b_divergence');
    expect(incidents[0].details).toMatch(/snapshot_delta=90/);
    expect(incidents[0].details).toMatch(/ledger_delta=40/);
    expect(incidents[0].details).toMatch(/b1_block=100/);
    expect(incidents[0].details).toMatch(/b2_block=200/);
  });

  it('(a) and (b) both diverging with an unchanged multiplier opens two incidents', async () => {
    await seedSnapshot(TOKEN_ID, {
      block: 100,
      treasuryBalance: '500',
      totalSupply: '1000',
      uiMultiplier: '1000000000000000000',
      isBaseline: true,
    });
    // No events recorded at all, but both snapshot values moved.
    await seedSnapshot(TOKEN_ID, {
      block: 200,
      treasuryBalance: '550',
      totalSupply: '1100',
      uiMultiplier: '1000000000000000000', // unchanged
    });

    const result = await runR0(env.DB, TOKEN_ID, [TREASURY], NOW, COVERING_CURSOR);
    expect(result).toBe('incident');

    const incidents = await incidentRows();
    expect(incidents.map((i) => i.type).sort()).toEqual(['r0a_divergence', 'r0b_divergence']);
    expect(await anomalyRows()).toEqual([]);
  });

  it('a multiplier change does not excuse a raw supply divergence: incident with the multiplier as context, once', async () => {
    await seedSnapshot(TOKEN_ID, {
      block: 100,
      treasuryBalance: '500',
      totalSupply: '1000',
      uiMultiplier: '1000000000000000000',
      isBaseline: true,
    });
    // No mint/burn events: raw supply moved with nothing in the ledger, and the multiplier moved too.
    await seedSnapshot(TOKEN_ID, {
      block: 200,
      treasuryBalance: '500',
      totalSupply: '1050',
      uiMultiplier: '1050000000000000000',
    });

    expect(await runR0(env.DB, TOKEN_ID, [TREASURY], NOW, COVERING_CURSOR)).toBe('incident');
    expect(await runR0(env.DB, TOKEN_ID, [TREASURY], NOW, COVERING_CURSOR)).toBe('incident');

    const incidents = await incidentRows();
    expect(incidents.map((i) => i.type)).toEqual(['r0b_divergence']);
    expect(incidents[0].details).toContain('snapshot_delta=50 ledger_delta=0');
    expect(incidents[0].details).toContain('ui_multiplier=1000000000000000000->1050000000000000000');
    expect(await anomalyRows()).toEqual([]);
  });

  it('a NULL multiplier on either side blocks the rebase bucket: incident, no anomaly row', async () => {
    await seedSnapshot(TOKEN_ID, {
      block: 100,
      treasuryBalance: '500',
      totalSupply: '1000',
      uiMultiplier: null, // genuine revert — no multiplier
      isBaseline: true,
    });
    await seedSnapshot(TOKEN_ID, {
      block: 200,
      treasuryBalance: '500',
      totalSupply: '1050', // unexplained by ledger (no events)
      uiMultiplier: '1050000000000000000', // the other side IS non-null and differs
    });

    const result = await runR0(env.DB, TOKEN_ID, [TREASURY], NOW, COVERING_CURSOR);
    expect(result).toBe('incident');

    const incidents = await incidentRows();
    expect(incidents.length).toBe(1);
    expect(incidents[0].type).toBe('r0b_divergence');
    expect(await anomalyRows()).toEqual([]);
  });

  it('boundary: an event at B1.block is excluded (> B1, not >=)', async () => {
    await seedSnapshot(TOKEN_ID, { block: 100, treasuryBalance: '500', totalSupply: '1000', isBaseline: true });
    // This mint lands exactly on B1's own block — it must NOT be counted into the B1->B2 window.
    await seedEvent(TOKEN_ID, { block: 100, from: ZERO_ADDR, to: TREASURY, value: '500', kind: 'mint' });
    // Snapshots show no actual change across the interval.
    await seedSnapshot(TOKEN_ID, { block: 200, treasuryBalance: '500', totalSupply: '1000' });

    const result = await runR0(env.DB, TOKEN_ID, [TREASURY], NOW, COVERING_CURSOR);
    // If the event at block 100 were wrongly included, ledger delta would be 500 against a
    // snapshot delta of 0 -> incident. Excluding it correctly yields 'ok'.
    expect(result).toBe('ok');
    expect(await incidentRows()).toEqual([]);
  });

  it('boundary: an event at B2.block is included (<= B2)', async () => {
    await seedSnapshot(TOKEN_ID, { block: 100, treasuryBalance: '500', totalSupply: '1000', isBaseline: true });
    // This mint lands exactly on B2's own block — it MUST be counted into the B1->B2 window.
    await seedEvent(TOKEN_ID, { block: 200, from: ZERO_ADDR, to: TREASURY, value: '300', kind: 'mint' });
    await seedSnapshot(TOKEN_ID, { block: 200, treasuryBalance: '800', totalSupply: '1300' });

    const result = await runR0(env.DB, TOKEN_ID, [TREASURY], NOW, COVERING_CURSOR);
    // If the event at block 200 were wrongly excluded, ledger delta would be 0 against a
    // snapshot delta of 300 -> incident. Including it correctly yields 'ok'.
    expect(result).toBe('ok');
    expect(await incidentRows()).toEqual([]);
  });

  it('R0(a) is skipped for a token with no treasuries; only R0(b) runs', async () => {
    await seedToken(2, USER_B, []);
    await seedSnapshot(2, { block: 100, treasuryBalance: null, totalSupply: '1000', isBaseline: true });
    // A mint whose recipient is irrelevant to R0(a) since there is no treasury set to check against.
    await seedEvent(2, { block: 150, from: ZERO_ADDR, to: USER_A, value: '100', kind: 'mint' });
    await seedSnapshot(2, { block: 200, treasuryBalance: null, totalSupply: '1100' });

    const result = await runR0(env.DB, 2, [], NOW, COVERING_CURSOR);
    expect(result).toBe('ok');
    expect(await incidentRows()).toEqual([]);
  });

  it('era isolation: a baseline is never paired with an older pre-baseline snapshot', async () => {
    // Old era's last snapshot — wildly inconsistent with the new baseline if ever compared.
    await seedSnapshot(TOKEN_ID, {
      block: 100,
      treasuryBalance: '999999',
      totalSupply: '999999',
      isBaseline: false,
      ts: '2026-09-01T00:00:00.000Z',
    });
    // A fresh baseline after a declared gap (gaps.ts's rebaseline) — the newest row, is_baseline=1.
    await seedSnapshot(TOKEN_ID, {
      block: 500,
      treasuryBalance: '1',
      totalSupply: '1',
      isBaseline: true,
      ts: NOW,
    });

    const result = await runR0(env.DB, TOKEN_ID, [TREASURY], NOW, COVERING_CURSOR);
    // Only 1 snapshot exists in the new era (the baseline itself) -> not enough to reconcile yet.
    expect(result).toBe('ok');
    expect(await incidentRows()).toEqual([]);
    expect(await anomalyRows()).toEqual([]);
  });

  it('era isolation control: a baseline can serve as B1 when a later snapshot follows', async () => {
    await seedSnapshot(TOKEN_ID, {
      block: 100,
      treasuryBalance: '500',
      totalSupply: '1000',
      isBaseline: true, // baseline as B1 — explicitly allowed by amendment 2
      ts: '2026-09-01T00:00:00.000Z',
    });
    await seedEvent(TOKEN_ID, { block: 150, from: ZERO_ADDR, to: TREASURY, value: '20', kind: 'mint' });
    await seedSnapshot(TOKEN_ID, { block: 200, treasuryBalance: '520', totalSupply: '1020', ts: NOW });

    const result = await runR0(env.DB, TOKEN_ID, [TREASURY], NOW, COVERING_CURSOR);
    expect(result).toBe('ok');
  });

  it('three snapshots whose latest two reconcile are ok even if an older row would not', async () => {
    await seedSnapshot(TOKEN_ID, {
      block: 50,
      treasuryBalance: '1',
      totalSupply: '1',
      isBaseline: true,
      ts: '2026-08-30T00:00:00.000Z',
    });
    await seedSnapshot(TOKEN_ID, {
      block: 100,
      treasuryBalance: '500',
      totalSupply: '1000',
      ts: '2026-09-01T00:00:00.000Z',
    });
    await seedSnapshot(TOKEN_ID, { block: 200, treasuryBalance: '500', totalSupply: '1000', ts: NOW });

    const result = await runR0(env.DB, TOKEN_ID, [TREASURY], NOW, COVERING_CURSOR);
    expect(result).toBe('ok');
    expect(await incidentRows()).toEqual([]);
  });

  // The two-if netting in the R0(a)/R0(b) accumulators must not become if/else-if: that would drop
  // one leg of a double-membership event and raise false divergence incidents.

  it('a treasury-to-treasury transfer nets to zero in R0(a)', async () => {
    // runR0 takes `treasuries` as a parameter, so the seeded tokens row's treasury column is irrelevant.
    // An internal transfer between two treasuries leaves the summed balance unchanged.
    await seedSnapshot(TOKEN_ID, { block: 100, treasuryBalance: '500', totalSupply: '1000', isBaseline: true });
    await seedEvent(TOKEN_ID, { block: 150, from: TREASURY, to: TREASURY_2, value: '200', kind: 'transfer' });
    await seedSnapshot(TOKEN_ID, { block: 200, treasuryBalance: '500', totalSupply: '1000' });

    const result = await runR0(env.DB, TOKEN_ID, [TREASURY, TREASURY_2], NOW, COVERING_CURSOR);
    // With else-if, `to∈T` would fire first (+200) and the `from∈T` leg (-200) never run: false r0a_divergence.
    expect(result).toBe('ok');
    expect(await incidentRows()).toEqual([]);
  });

  it('a 0x0-to-0x0 event nets to zero in R0(b)', async () => {
    await seedSnapshot(TOKEN_ID, { block: 100, treasuryBalance: '500', totalSupply: '1000', isBaseline: true });
    // from and to are both the zero address: a mint (+value) and a burn (-value), netting to zero supply change.
    await seedEvent(TOKEN_ID, { block: 150, from: ZERO_ADDR, to: ZERO_ADDR, value: '777', kind: 'transfer' });
    await seedSnapshot(TOKEN_ID, { block: 200, treasuryBalance: '500', totalSupply: '1000' });

    const result = await runR0(env.DB, TOKEN_ID, [TREASURY], NOW, COVERING_CURSOR);
    // With else-if, `from===ZERO_ADDR` would fire first (+777) and the burn leg never run: false r0b_divergence.
    expect(result).toBe('ok');
    expect(await incidentRows()).toEqual([]);
  });

  it('a NULL multiplier on B2 only gives an incident without the multiplier note', async () => {
    await seedSnapshot(TOKEN_ID, {
      block: 100,
      treasuryBalance: '500',
      totalSupply: '1000',
      uiMultiplier: '1000000000000000000', // non-NULL on B1 this time
      isBaseline: true,
    });
    await seedSnapshot(TOKEN_ID, {
      block: 200,
      treasuryBalance: '500',
      totalSupply: '1050', // unexplained by ledger (no events)
      uiMultiplier: null, // B2 reverts — genuine "no multiplier"
    });

    const result = await runR0(env.DB, TOKEN_ID, [TREASURY], NOW, COVERING_CURSOR);
    expect(result).toBe('incident');

    const incidents = await incidentRows();
    expect(incidents.length).toBe(1);
    expect(incidents[0].type).toBe('r0b_divergence');
    expect(await anomalyRows()).toEqual([]);
  });

  // The ingest cursor can lag the pinned snapshot block, and reconciling against an incomplete
  // ledger window would raise false divergence incidents. A lagging cursor must defer, never guess.

  it('ledger-behind: a cursor strictly behind B2.block writes nothing', async () => {
    await seedSnapshot(TOKEN_ID, { block: 100, treasuryBalance: '500', totalSupply: '1000', isBaseline: true });
    await seedSnapshot(TOKEN_ID, { block: 200, treasuryBalance: '500', totalSupply: '1000' });

    // Cursor is only at 199 — one block short of covering B2 (200).
    const result = await runR0(env.DB, TOKEN_ID, [TREASURY], NOW, 199);
    expect(result).toBe('ledger-behind');
    expect(await incidentRows()).toEqual([]);
    expect(await anomalyRows()).toEqual([]);
  });

  it('ledger-behind boundary: a cursor exactly at B2.block reconciles (>=, not >)', async () => {
    await seedSnapshot(TOKEN_ID, { block: 100, treasuryBalance: '500', totalSupply: '1000', isBaseline: true });
    await seedEvent(TOKEN_ID, { block: 150, from: ZERO_ADDR, to: TREASURY, value: '20', kind: 'mint' });
    await seedSnapshot(TOKEN_ID, { block: 200, treasuryBalance: '520', totalSupply: '1020' });

    // Cursor sits exactly on B2's own block — the ledger through block 200 is fully ingested.
    const result = await runR0(env.DB, TOKEN_ID, [TREASURY], NOW, 200);
    expect(result).toBe('ok');
    expect(await incidentRows()).toEqual([]);
  });

  it('a fixture that would produce an r0a_divergence defers cleanly when the cursor lags', async () => {
    await seedSnapshot(TOKEN_ID, { block: 100, treasuryBalance: '500', totalSupply: '1000', isBaseline: true });
    // A legitimate issue (treasury -> user, 30) that hasn't been ingested yet; same shape as the r0a test above.
    await seedEvent(TOKEN_ID, { block: 150, from: ZERO_ADDR, to: TREASURY, value: '100', kind: 'mint' });
    await seedSnapshot(TOKEN_ID, { block: 200, treasuryBalance: '570', totalSupply: '1100' });

    // Cursor lags B2 (200) — the ledger window is genuinely incomplete right now.
    const behindResult = await runR0(env.DB, TOKEN_ID, [TREASURY], NOW, 150);
    expect(behindResult).toBe('ledger-behind');
    expect(await incidentRows()).toEqual([]);
    expect(await anomalyRows()).toEqual([]);

    // Re-evaluated after the cursor catches up, the missing issue produces the real incident: deferral hid nothing.
    const caughtUpResult = await runR0(env.DB, TOKEN_ID, [TREASURY], NOW, COVERING_CURSOR);
    expect(caughtUpResult).toBe('incident');
    const incidents = await incidentRows();
    expect(incidents.length).toBe(1);
    expect(incidents[0].type).toBe('r0a_divergence');
  });

  // Dedup on (token_id, type, window): runR0 once opened the same divergence twice for one (B1,B2] window.

  it('running runR0 twice over the same diverging window opens one r0a_divergence', async () => {
    await seedSnapshot(TOKEN_ID, { block: 100, treasuryBalance: '500', totalSupply: '1000', isBaseline: true });
    await seedEvent(TOKEN_ID, { block: 150, from: ZERO_ADDR, to: TREASURY, value: '100', kind: 'mint' }); // the issue-out-30 event is missing
    await seedSnapshot(TOKEN_ID, { block: 200, treasuryBalance: '570', totalSupply: '1100' });

    const first = await runR0(env.DB, TOKEN_ID, [TREASURY], NOW, COVERING_CURSOR);
    expect(first).toBe('incident');
    expect((await incidentRows()).length).toBe(1);

    // Re-running over the exact same pair (e.g. a re-tick after a mid-tick crash) must not draft a second row.
    const second = await runR0(env.DB, TOKEN_ID, [TREASURY], '2026-09-02T13:00:00.000Z', COVERING_CURSOR);
    expect(second).toBe('incident'); // the pair still genuinely diverges — correctly reported
    const incidents = await incidentRows();
    expect(incidents.length).toBe(1); // but NO new row was written
    expect(incidents[0].window_from_block).toBe(100);
    expect(incidents[0].window_to_block).toBe(200);
  });

  it('dedup is per rule: an open r0a stays deduped while a newly diverging r0b opens', async () => {
    await seedSnapshot(TOKEN_ID, { block: 100, treasuryBalance: '500', totalSupply: '1000', isBaseline: true });
    await seedSnapshot(TOKEN_ID, { block: 200, treasuryBalance: '550', totalSupply: '1000' }); // only (a) diverges (no events at all)

    const first = await runR0(env.DB, TOKEN_ID, [TREASURY], NOW, COVERING_CURSOR);
    expect(first).toBe('incident');
    expect((await incidentRows()).map((i) => i.type)).toEqual(['r0a_divergence']);

    // The same window now also diverges on total_supply: the open r0a stays deduped and a new r0b opens.
    await env.DB.prepare('UPDATE balance_snapshots SET total_supply = ? WHERE token_id = ? AND block = 200')
      .bind('1050', TOKEN_ID)
      .run();

    const second = await runR0(env.DB, TOKEN_ID, [TREASURY], '2026-09-02T13:00:00.000Z', COVERING_CURSOR);
    expect(second).toBe('incident');
    const incidents = await incidentRows();
    expect(incidents.map((i) => i.type).sort()).toEqual(['r0a_divergence', 'r0b_divergence']); // (a) deduped, (b) is new
    expect(incidents.every((i) => i.window_from_block === 100 && i.window_to_block === 200)).toBe(true);
  });

  it('dedup covers unresolved incidents only: after resolution a repeat opens a new one', async () => {
    await seedSnapshot(TOKEN_ID, { block: 100, treasuryBalance: '500', totalSupply: '1000', isBaseline: true });
    await seedEvent(TOKEN_ID, { block: 150, from: ZERO_ADDR, to: TREASURY, value: '100', kind: 'mint' });
    await seedSnapshot(TOKEN_ID, { block: 200, treasuryBalance: '570', totalSupply: '1100' });

    const first = await runR0(env.DB, TOKEN_ID, [TREASURY], NOW, COVERING_CURSOR);
    expect(first).toBe('incident');
    expect((await incidentRows()).length).toBe(1);

    // Once the existing incident is resolved, a repeat divergence over the same window is new signal.
    await env.DB.prepare('UPDATE integrity_incidents SET resolved = 1 WHERE id = 1').run();

    const second = await runR0(env.DB, TOKEN_ID, [TREASURY], '2026-09-02T13:00:00.000Z', COVERING_CURSOR);
    expect(second).toBe('incident');
    const incidents = await incidentRows();
    expect(incidents.length).toBe(2); // the resolved one, plus a fresh open one
    expect(incidents.filter((i) => i.resolved === 0).length).toBe(1);
  });

  it('dedup does not cross windows: the same token and type with a different pair opens its own incident', async () => {
    await seedSnapshot(TOKEN_ID, { block: 100, treasuryBalance: '500', totalSupply: '1000', isBaseline: true });
    await seedEvent(TOKEN_ID, { block: 150, from: ZERO_ADDR, to: TREASURY, value: '100', kind: 'mint' });
    await seedSnapshot(TOKEN_ID, { block: 200, treasuryBalance: '570', totalSupply: '1100' });
    await runR0(env.DB, TOKEN_ID, [TREASURY], NOW, COVERING_CURSOR);
    expect((await incidentRows()).length).toBe(1);

    // A third snapshot adds the window (200, 300) with the same "recorded mint, missing issue-out"
    // shape, so only (a) diverges and the test isolates "different window, same type".
    await seedEvent(TOKEN_ID, { block: 250, from: ZERO_ADDR, to: TREASURY, value: '100', kind: 'mint' });
    await seedSnapshot(TOKEN_ID, { block: 300, treasuryBalance: '640', totalSupply: '1200' });

    const result = await runR0(env.DB, TOKEN_ID, [TREASURY], '2026-09-02T13:00:00.000Z', COVERING_CURSOR);
    expect(result).toBe('incident');
    const incidents = await incidentRows();
    expect(incidents.length).toBe(2);
    expect(incidents.every((i) => i.type === 'r0a_divergence')).toBe(true); // same type both times
    expect(incidents.map((i) => `${i.window_from_block}-${i.window_to_block}`).sort()).toEqual(['100-200', '200-300']);
  });
});

describe('runR0 while the era is restarting (an open rebaseline)', () => {
  beforeEach(async () => {
    await resetDb();
    eventLogIndex = 0;
    // The registry now carries a second treasury; both snapshots below were read with the first only.
    await seedToken(TOKEN_ID, TOKEN_ADDR, [TREASURY, TREASURY_2]);
    await seedSnapshot(TOKEN_ID, { block: 100, treasuryBalance: '500', totalSupply: '1000', isBaseline: true });
    await seedSnapshot(TOKEN_ID, { block: 200, treasuryBalance: '500', totalSupply: '1007' });
    await seedEvent(TOKEN_ID, { block: 150, from: ZERO_ADDR, to: TREASURY_2, value: '7', kind: 'mint' });
  });

  const openRebaseline = () =>
    env.DB.prepare(
      `INSERT INTO integrity_incidents (token_id, opened_at, type, details, resolved) VALUES (?, ?, 'rebaseline', 'treasury set changed', 0)`
    ).bind(TOKEN_ID, NOW).run();

  it('the JNJ case of 2026-10-23: two old-era rows are not compared with the new treasury set, per token or in bulk', async () => {
    await openRebaseline();
    expect(await runR0(env.DB, TOKEN_ID, [TREASURY, TREASURY_2], NOW, COVERING_CURSOR)).toBe('era-restarting');
    const rows = (await loadLatestSnapshotRows(env.DB, [TOKEN_ID])).get(TOKEN_ID)!;
    expect(rows.map((r) => r.rebase_open)).toEqual([1, 1]);
    expect(r0WindowEventsStatement(env.DB, TOKEN_ID, rows, COVERING_CURSOR)).toBeNull();
    expect(await runR0(env.DB, TOKEN_ID, [TREASURY, TREASURY_2], NOW, COVERING_CURSOR, { rows })).toBe('era-restarting');
    expect((await incidentRows()).filter((i) => i.type !== 'rebaseline')).toEqual([]);
  });

  it('without an open rebaseline the same rows are compared, and the divergence is reported (the check is not weakened)', async () => {
    expect(await runR0(env.DB, TOKEN_ID, [TREASURY, TREASURY_2], NOW, COVERING_CURSOR)).toBe('incident');
    expect((await incidentRows()).map((i) => i.type)).toEqual(['r0a_divergence']);
  });

  it('a resolved rebaseline no longer holds the check back', async () => {
    await openRebaseline();
    await env.DB.prepare(`UPDATE integrity_incidents SET resolved = 1 WHERE type = 'rebaseline'`).run();
    const rows = (await loadLatestSnapshotRows(env.DB, [TOKEN_ID])).get(TOKEN_ID)!;
    expect(rows.every((r) => !r.rebase_open)).toBe(true);
    expect(await runR0(env.DB, TOKEN_ID, [TREASURY, TREASURY_2], NOW, COVERING_CURSOR, { rows })).toBe('incident');
  });
});
