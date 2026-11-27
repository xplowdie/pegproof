import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { reconcileHistory, readSupplyChangingBuckets, runHistoryPass, historyNote, PROOF_ROWS_PER_STATEMENT, SERIES_ROWS_PER_STATEMENT, SERIES_STATEMENT_MAX_BYTES } from '../src/history-proof.js';
import { BUCKET_BLOCKS } from '../src/materialize.js';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';

const EDGE = 7; // the snapshot block sits in bucket 7
const SNAP = EDGE * BUCKET_BLOCKS + 100;
const NOW = '2026-10-06T12:00:00.000Z';
const at = (minutes: number) => new Date(Date.parse(NOW) + minutes * 60_000).toISOString();

async function applySchema() {
  const statements = (schema as string)
    .split(';')
    .map((s: string) => s.trim())
    .filter((s: string) => s.length > 0)
    .map((s: string) => s.replace(/\s+/g, ' '));
  for (const stmt of statements) await env.DB.exec(stmt);
  // Clear everything this file writes, children before the tokens they reference, so that a test
  // whose storage reset was lost cannot leave rows behind for the next one.
  for (const table of [
    'token_history_proof',
    'token_days',
    'chain_days',
    'public_token_series',
    'public_site_series',
    'public_site_daily',
    'gaps',
    'events_buckets',
    'events',
    'public_token_summary',
    'balance_snapshots',
    'tokens',
  ]) {
    await env.DB.exec(`DELETE FROM ${table}`);
  }
}

/** Counts every statement the code prepares, including the ones it hands to db.batch(). */
function statementCounter(db: D1Database) {
  const counts = { prepared: 0 };
  const proxy = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'prepare') return (sql: string) => { counts.prepared++; return (target as any).prepare(sql); };
      if (prop === 'batch') return (stmts: D1PreparedStatement[]) => (target as any).batch(stmts);
      return Reflect.get(target, prop, receiver);
    },
  }) as D1Database;
  return { proxy, counts };
}

async function seedToken(id: number, decimals = 18) {
  await env.DB.prepare(
    "INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (?, ?, ?, ?, 'treasury', '[]')"
  ).bind(id, `0x${String(id).padStart(40, '0')}`, `T${id}`, decimals).run();
}

async function seedSnapshot(id: number, block: number, supply: string, ts = NOW) {
  await env.DB.prepare(
    "INSERT INTO balance_snapshots (token_id, ts, block, block_hash, total_supply, finalized) VALUES (?, ?, ?, '0xh', ?, 1)"
  ).bind(id, ts, block, supply).run();
}

/** A summary row and, when it has one, the balance_snapshots row it was taken from. */
async function seedSummary(id: number, o: { snapBlock: number | null; supply: string | null; ledger: number; time?: string | null }) {
  if (o.snapBlock !== null && o.supply !== null) await seedSnapshot(id, o.snapBlock, o.supply, o.time ?? NOW);
  await env.DB.prepare(
    `INSERT INTO public_token_summary (token_id, ticker, address, state_as_of_block, state_as_of_time, total_supply, ledger_as_of_block, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, `T${id}`, `0x${String(id).padStart(40, '0')}`, o.snapBlock, o.time === undefined ? NOW : o.time, o.supply, o.ledger, NOW).run();
}

async function seedBucket(id: number, bucket: number, mint: string, burn: string) {
  await env.DB.prepare(
    'INSERT INTO events_buckets (token_id, bucket, mint_count, mint_amount, burn_count, burn_amount, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).bind(id, bucket, mint === '0' ? 0 : 1, mint, burn === '0' ? 0 : 1, burn, NOW).run();
}

async function seedEvent(id: number, block: number, kind: string, value: string) {
  await env.DB.prepare(
    `INSERT INTO events (token_id, block, block_hash, tx_hash, log_index, from_addr, to_addr, value, kind)
     VALUES (?, ?, '0xb', ?, 0, '0xf', '0xt', ?, ?)`
  ).bind(id, block, `0x${id}-${block}-${kind}`, value, kind).run();
}

const proofRows = async () =>
  ((await env.DB.prepare('SELECT * FROM token_history_proof ORDER BY token_id').all()).results ?? []) as any[];

describe('reconcileHistory', () => {
  const token = (over: Partial<{ total_supply: string; ledger_as_of_block: number; covered: boolean }> = {}) => ({
    token_id: 1, snap_block: SNAP, total_supply: '850', ledger_as_of_block: SNAP, covered: true, ...over,
  });
  const buckets = [
    { token_id: 1, bucket: 5, mint_amount: '1000', burn_amount: '0' },
    { token_id: 1, bucket: 6, mint_amount: '0', burn_amount: '200' },
    { token_id: 1, bucket: EDGE, mint_amount: '999999', burn_amount: '0' }, // the snapshot's own bucket is never used whole
    { token_id: 2, bucket: 5, mint_amount: '5', burn_amount: '0' }, // another token's rows never leak
  ];
  const events = [
    { token_id: 1, block: EDGE * BUCKET_BLOCKS, kind: 'mint', value: '50' }, // first block of the bucket: counted
    { token_id: 1, block: SNAP, kind: 'burn', value: '0' }, // the snapshot block itself: counted
    { token_id: 1, block: SNAP + 1, kind: 'mint', value: '999' }, // after the snapshot: ignored
    { token_id: 1, block: EDGE * BUCKET_BLOCKS - 1, kind: 'mint', value: '7' }, // bucket 6, already in its bucket row
    { token_id: 2, block: SNAP, kind: 'mint', value: '3' },
  ];

  it('adds whole buckets below the snapshot bucket plus events from that bucket start through the snapshot block', () => {
    expect(reconcileHistory([token()], buckets, events)).toEqual([
      { token_id: 1, snap_block: SNAP, net: '850', total_supply: '850', diff: '0', status: 'match' },
    ]);
  });

  it('publishes the signed difference (net minus supply) when it does not reconcile', () => {
    expect(reconcileHistory([token({ total_supply: '900' })], buckets, events)[0]).toMatchObject({ net: '850', diff: '-50', status: 'mismatch' });
  });

  it('never compares when the ledger has not reached the snapshot block', () => {
    expect(reconcileHistory([token({ ledger_as_of_block: SNAP - 1 })], buckets, events)[0]).toEqual({
      token_id: 1, snap_block: SNAP, net: null, total_supply: '850', diff: null, status: 'ledger-behind',
    });
  });

  it('never compares a token that has no snapshot at or below its watermark', () => {
    expect(reconcileHistory([token({ covered: false })], buckets, events)[0]).toMatchObject({ net: null, diff: null, status: 'ledger-behind' });
  });

  it('is exact far beyond 64-bit integers', () => {
    const big = '123456789012345678901234';
    const rows = reconcileHistory(
      [{ token_id: 1, snap_block: SNAP, total_supply: '123456789012345678901233', ledger_as_of_block: SNAP, covered: true }],
      [{ token_id: 1, bucket: 0, mint_amount: big, burn_amount: '1' }],
      []
    );
    expect(rows[0]).toMatchObject({ net: '123456789012345678901233', diff: '0', status: 'match' });
  });
});

describe('runHistoryPass', () => {
  beforeEach(applySchema);

  async function seedFourTokens() {
    for (const id of [1, 2, 3, 4]) await seedToken(id);
    for (const id of [1, 2, 3]) {
      await seedBucket(id, 5, '1000', '0');
      await seedBucket(id, 6, '0', '200');
      await seedEvent(id, EDGE * BUCKET_BLOCKS + 10, 'mint', '50');
      await seedEvent(id, SNAP + 5, 'mint', '999'); // after the snapshot block
      await seedEvent(id, EDGE * BUCKET_BLOCKS + 20, 'transfer', '77'); // not a supply change
    }
    await seedSummary(1, { snapBlock: SNAP, supply: '850', ledger: SNAP + 10 });
    await seedSummary(2, { snapBlock: SNAP, supply: '851', ledger: SNAP + 10 });
    await seedSummary(3, { snapBlock: SNAP, supply: '850', ledger: SNAP - 1 });
    await seedSummary(4, { snapBlock: null, supply: null, ledger: SNAP, time: null }); // never snapshotted
  }

  it('writes one row per snapshotted token: match, mismatch, ledger-behind', async () => {
    await seedFourTokens();
    const outcome = await runHistoryPass(env.DB, NOW);
    expect(outcome).toEqual({ ran: true, match: 1, mismatch: 1, behind: 1, seriesBuilt: 3 });
    const rows = await proofRows();
    expect(rows.map((r) => [r.token_id, r.status, r.net, r.diff])).toEqual([
      [1, 'match', '850', '0'],
      [2, 'mismatch', '850', '-1'],
      [3, 'ledger-behind', null, null],
    ]);
    expect(rows.every((r) => r.checked_at === NOW && r.snap_block === SNAP)).toBe(true);
    expect(historyNote(outcome as Extract<typeof outcome, { ran: true }>)).toBe(
      'history proof: 1 match, 1 mismatch, 1 ledger-behind; daily series rebuilt for 3 tokens'
    );
  });

  it('runs at most once per 55 minutes, and the skip costs one statement', async () => {
    await seedFourTokens();
    await runHistoryPass(env.DB, NOW);
    const { proxy, counts } = statementCounter(env.DB);
    expect(await runHistoryPass(proxy, at(30))).toEqual({ ran: false });
    expect(counts.prepared).toBe(1);
    expect((await runHistoryPass(env.DB, at(56))).ran).toBe(true);
    expect((await proofRows())[0].checked_at).toBe(at(56));
  });

  it('uses a fixed number of statements however many tokens there are, and writes the series in multi-row upserts', async () => {
    const ids = Array.from({ length: 40 }, (_, i) => i + 1);
    await env.DB.batch(
      ids.map((id) =>
        env.DB.prepare(
          "INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (?, ?, ?, 18, 'treasury', '[]')"
        ).bind(id, `0x${String(id).padStart(40, '0')}`, `T${id}`)
      )
    );
    await env.DB.batch(
      ids.map((id) =>
        env.DB.prepare(
          'INSERT INTO public_token_summary (token_id, ticker, address, state_as_of_block, state_as_of_time, total_supply, ledger_as_of_block, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        ).bind(id, `T${id}`, `0x${String(id).padStart(40, '0')}`, SNAP, NOW, '0', SNAP, NOW)
      )
    );
    await env.DB.batch(
      ids.map((id) =>
        env.DB.prepare(
          "INSERT INTO balance_snapshots (token_id, ts, block, block_hash, total_supply, finalized) VALUES (?, ?, ?, '0xh', '0', 1)"
        ).bind(id, NOW, SNAP)
      )
    );
    const first = statementCounter(env.DB);
    expect(await runHistoryPass(first.proxy, NOW)).toMatchObject({ ran: true, seriesBuilt: 40 }); // first run of the day
    // proof: gate + token read + bucket scan + events read + ceil(40 / 14) upsert chunks + chain_days + token_days;
    // series: chain_days, token_days, gaps and site-daily reads + ceil(40 / 33) series upserts + the site row
    expect(first.counts.prepared).toBe(
      4 + Math.ceil(40 / PROOF_ROWS_PER_STATEMENT) + 2 + 4 + Math.ceil(40 / SERIES_ROWS_PER_STATEMENT) + 1
    );
    const seriesRows: any = await env.DB.prepare('SELECT COUNT(*) AS n FROM public_token_series').first();
    expect(seriesRows?.n).toBe(40);

    const { proxy, counts } = statementCounter(env.DB);
    const outcome = await runHistoryPass(proxy, at(60)); // proof only: the series is already built today
    expect(outcome).toMatchObject({ ran: true, seriesBuilt: 0 });
    expect(counts.prepared).toBe(4 + Math.ceil(40 / PROOF_ROWS_PER_STATEMENT) + 2);
  });

  it('skips buckets with no mints or burns: the net is unchanged and the scan does not return them', async () => {
    await seedToken(1);
    await seedSummary(1, { snapBlock: SNAP, supply: '800', ledger: SNAP });
    await seedBucket(1, 5, '1000', '0');
    await seedBucket(1, 6, '0', '200');
    await env.DB.prepare(
      'INSERT INTO events_buckets (token_id, bucket, mint_amount, burn_amount, issue_count, redeem_count, updated_at) VALUES (1, 4, ?, ?, 3, 2, ?)'
    ).bind('0', '0', NOW).run();
    expect((await readSupplyChangingBuckets(env.DB)).map((b) => b.bucket)).toEqual([5, 6]);
    expect(await runHistoryPass(env.DB, NOW)).toMatchObject({ ran: true, match: 1, mismatch: 0, behind: 0 });
  });

  it('a failing series rebuild is retried at the proof cadence, never on every tick', async () => {
    await seedToken(1);
    await seedSummary(1, { snapBlock: SNAP, supply: '0', ledger: SNAP });
    await env.DB.exec('DROP TABLE public_token_series');
    await expect(runHistoryPass(env.DB, NOW)).rejects.toThrow(); // the proof rows are written first
    expect((await proofRows())[0].checked_at).toBe(NOW);
    const { proxy, counts } = statementCounter(env.DB);
    expect(await runHistoryPass(proxy, at(10))).toEqual({ ran: false });
    expect(counts.prepared).toBe(1);
  });

  it('records the day boundary and per-token day facts, and rebuilds the series once per UTC day', async () => {
    for (const id of [1, 2]) await seedToken(id, 0);
    await seedSummary(1, { snapBlock: 6 * BUCKET_BLOCKS + 500, supply: '120', ledger: 6 * BUCKET_BLOCKS + 900 });
    await seedSummary(2, { snapBlock: 6 * BUCKET_BLOCKS + 700, supply: '5', ledger: 6 * BUCKET_BLOCKS + 900 });
    await env.DB.prepare(
      "UPDATE public_token_summary SET ui_multiplier = '2000000000000000000', price_answer = '300000000', price_decimals = 8, price_paused = 0 WHERE token_id = 1"
    ).run();
    await env.DB.prepare("INSERT INTO chain_days (day, block) VALUES ('2026-10-04', ?), ('2026-10-05', ?)").bind(3 * BUCKET_BLOCKS + 10, 5 * BUCKET_BLOCKS + 10).run();
    await seedBucket(1, 2, '100', '0');
    await seedBucket(1, 4, '50', '0');
    await seedBucket(1, 5, '0', '30');
    await seedBucket(2, 5, '5', '0');
    await env.DB.prepare(
      "INSERT INTO public_site_daily (day, total_usd, priced_tokens, measured_7d, grew_7d, shrank_7d, flat_7d, as_of_time, as_of_block) VALUES ('2026-10-05', 360, 1, 0, 0, 0, 0, ?, 1)"
    ).bind(NOW).run();

    const outcome = await runHistoryPass(env.DB, NOW);
    expect(outcome).toMatchObject({ ran: true, seriesBuilt: 2 });

    // today's boundary is the earliest snapshot block of today among the summaries
    const today: any = await env.DB.prepare("SELECT block FROM chain_days WHERE day = '2026-10-06'").first();
    expect(today?.block).toBe(6 * BUCKET_BLOCKS + 500);
    const td: any = await env.DB.prepare("SELECT * FROM token_days WHERE token_id = 1 AND day = '2026-10-06'").first();
    expect(td).toMatchObject({ ui_multiplier: '2000000000000000000', price_answer: '300000000', price_decimals: 8, price_paused: 0 });

    const s1 = JSON.parse(((await env.DB.prepare('SELECT json FROM public_token_series WHERE token_id = 1').first()) as any).json);
    expect(s1.points.map((p: any[]) => [p[0], p[2], p[3], p[4]])).toEqual([
      ['2026-10-04', '100', 200, null],
      ['2026-10-05', '150', 300, null],
      ['2026-10-06', '120', 240, 360], // 120 tokens × $3.00
    ]);
    expect(s1.multiplier_from).toBe('2026-10-06');

    const site = JSON.parse(((await env.DB.prepare('SELECT json, built_day FROM public_site_series WHERE id = 1').first()) as any).json);
    expect(site.built_day).toBe('2026-10-06');
    expect(Object.keys(site.sparklines).sort()).toEqual([`0x${'1'.padStart(40, '0')}`, `0x${'2'.padStart(40, '0')}`]);
    expect(site.total_usd).toEqual([['2026-10-05', 360, 1]]);

    expect(await runHistoryPass(env.DB, at(60))).toMatchObject({ ran: true, seriesBuilt: 0 });
    // a new UTC day with no snapshot yet has no day boundary: the series stays due, nothing is stamped
    expect(await runHistoryPass(env.DB, '2026-10-07T00:30:00.000Z')).toMatchObject({ ran: true, seriesBuilt: 0 });
    const stamp: any = await env.DB.prepare('SELECT built_day FROM public_site_series WHERE id = 1').first();
    expect(stamp.built_day).toBe('2026-10-06');
    // once a snapshot of the new day exists, the next hourly pass builds it
    await env.DB.prepare("UPDATE public_token_summary SET state_as_of_time = '2026-10-07T01:00:00.000Z', state_as_of_block = ?").bind(7 * BUCKET_BLOCKS + 5).run();
    expect(await runHistoryPass(env.DB, '2026-10-07T01:35:00.000Z')).toMatchObject({ ran: true, seriesBuilt: 2 });
  });

  it('splits a series statement by bytes as well as by rows', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => i + 1);
    await env.DB.batch(ids.map((id) => env.DB.prepare("INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (?, ?, ?, 18, 'treasury', '[]')").bind(id, `0x${String(id).padStart(40, '0')}`, `T${id}`)));
    await env.DB.batch(ids.map((id) => env.DB.prepare('INSERT INTO public_token_summary (token_id, ticker, address, state_as_of_block, state_as_of_time, total_supply, ledger_as_of_block, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(id, `T${id}`, `0x${String(id).padStart(40, '0')}`, SNAP, NOW, '0', SNAP, NOW)));
    await env.DB.batch(ids.map((id) => env.DB.prepare("INSERT INTO balance_snapshots (token_id, ts, block, block_hash, total_supply, finalized) VALUES (?, ?, ?, '0xh', '0', 1)").bind(id, NOW, SNAP)));
    // every series carries the unresolved gaps, so many gaps make each row large
    const gapRows = Array.from({ length: 4000 }, (_, i) => i);
    const gapStatements: D1PreparedStatement[] = [];
    for (let i = 0; i < gapRows.length; i += 30) {
      const part = gapRows.slice(i, i + 30);
      gapStatements.push(
        env.DB.prepare(`INSERT INTO gaps (from_block, to_block, reason) VALUES ${part.map(() => "(?, ?, 'x')").join(',')}`).bind(...part.flatMap((g) => [g * 1000, g * 1000 + 999]))
      );
    }
    await env.DB.batch(gapStatements);
    const { proxy, counts } = statementCounter(env.DB);
    expect(await runHistoryPass(proxy, NOW)).toMatchObject({ ran: true, seriesBuilt: 12 });
    const sizes = ((await env.DB.prepare('SELECT length(json) AS n FROM public_token_series').all()).results ?? []) as any[];
    expect(sizes.length).toBe(12);
    const perRow = sizes[0].n;
    const perStatement = Math.max(1, Math.floor(SERIES_STATEMENT_MAX_BYTES / perRow));
    expect(perStatement).toBeLessThan(12); // the fixture really forces a byte split
    const upserts = Math.ceil(12 / perStatement);
    // gate + token read + scan + events + proof upsert + 2 day inserts + 4 reads + series upserts + site row
    expect(counts.prepared).toBe(4 + 1 + 2 + 4 + upserts + 1);
  }, 60_000);

  it('builds no point beyond a token ledger watermark', async () => {
    await seedToken(1, 0);
    await seedSummary(1, { snapBlock: 6 * BUCKET_BLOCKS + 500, supply: '120', ledger: 6 * BUCKET_BLOCKS + 900 });
    await env.DB.prepare('UPDATE public_token_summary SET ledger_as_of_block = ? WHERE token_id = 1').bind(5 * BUCKET_BLOCKS + 3).run();
    await env.DB.prepare("INSERT INTO chain_days (day, block) VALUES ('2026-10-04', ?), ('2026-10-05', ?)").bind(3 * BUCKET_BLOCKS + 10, 5 * BUCKET_BLOCKS + 10).run();
    await seedBucket(1, 2, '100', '0');
    await runHistoryPass(env.DB, NOW);
    const s: any = JSON.parse(((await env.DB.prepare('SELECT json FROM public_token_series WHERE token_id = 1').first()) as any).json);
    // edge 5 reads block 5*BB-1, edge 6 (today) would read 6*BB-1 > watermark
    expect(s.points.map((p: any[]) => p[0])).toEqual(['2026-10-04', '2026-10-05']);
  });

  it('reconciles at the newest snapshot the ledger has reached, not at a newer one above the watermark', async () => {
    await seedToken(1);
    await seedBucket(1, 5, '1000', '0');
    await seedBucket(1, 6, '0', '200');
    await seedEvent(1, EDGE * BUCKET_BLOCKS + 10, 'mint', '50');
    await seedEvent(1, SNAP + 20, 'mint', '149'); // between the two snapshots, above the watermark
    await seedSnapshot(1, SNAP - 40, '800', at(-70)); // older, also covered: never the one used
    await seedSnapshot(1, SNAP, '850', at(-10));
    // the summary carries this tick's snapshot, above the watermark SNAP + 10
    await seedSummary(1, { snapBlock: SNAP + 50, supply: '999', ledger: SNAP + 10 });
    expect(await runHistoryPass(env.DB, NOW)).toMatchObject({ ran: true, match: 1, mismatch: 0, behind: 0 });
    expect((await proofRows())[0]).toMatchObject({ snap_block: SNAP, total_supply: '850', net: '850', diff: '0', status: 'match' });
  });

  it('is ledger-behind when no snapshot is at or below the watermark, and records the newest snapshot', async () => {
    await seedToken(1);
    await seedBucket(1, 5, '1000', '0');
    await seedSummary(1, { snapBlock: SNAP + 50, supply: '999', ledger: SNAP + 10 });
    expect(await runHistoryPass(env.DB, NOW)).toMatchObject({ ran: true, match: 0, mismatch: 0, behind: 1 });
    expect((await proofRows())[0]).toMatchObject({ snap_block: SNAP + 50, total_supply: '999', net: null, diff: null, status: 'ledger-behind' });
  });

  it('keeps the proof statement count fixed with 30 tokens that each hold several snapshots', async () => {
    const ids = Array.from({ length: 30 }, (_, i) => i + 1);
    await env.DB.batch(
      ids.map((id) =>
        env.DB.prepare(
          "INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (?, ?, ?, 18, 'treasury', '[]')"
        ).bind(id, `0x${String(id).padStart(40, '0')}`, `T${id}`)
      )
    );
    // three snapshots per token; even ids have the watermark between the second and third,
    // odd ids below all three
    await env.DB.batch(
      ids.flatMap((id) =>
        [SNAP - 20, SNAP, SNAP + 50].map((block) =>
          env.DB.prepare(
            "INSERT INTO balance_snapshots (token_id, ts, block, block_hash, total_supply, finalized) VALUES (?, ?, ?, '0xh', '0', 1)"
          ).bind(id, NOW, block)
        )
      )
    );
    await env.DB.batch(
      ids.map((id) =>
        env.DB.prepare(
          'INSERT INTO public_token_summary (token_id, ticker, address, state_as_of_block, state_as_of_time, total_supply, ledger_as_of_block, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        ).bind(id, `T${id}`, `0x${String(id).padStart(40, '0')}`, SNAP + 50, NOW, '0', id % 2 === 0 ? SNAP + 10 : SNAP - 30, NOW)
      )
    );
    for (const id of ids) await seedEvent(id, EDGE * BUCKET_BLOCKS + 10, 'mint', '0');
    await env.DB.prepare("INSERT INTO public_site_series (id, json, built_day) VALUES (1, '{}', ?)").bind(NOW.slice(0, 10)).run();
    const { proxy, counts } = statementCounter(env.DB);
    expect(await runHistoryPass(proxy, NOW)).toMatchObject({ ran: true, match: 15, mismatch: 0, behind: 15, seriesBuilt: 0 });
    // gate + token read + bucket scan + events read + ceil(30 / 14) upsert chunks + chain_days + token_days
    expect(counts.prepared).toBe(4 + Math.ceil(30 / PROOF_ROWS_PER_STATEMENT) + 2);
    const rows = await proofRows();
    expect(rows.filter((r) => r.token_id % 2 === 0).every((r) => r.snap_block === SNAP && r.status === 'match')).toBe(true);
    expect(rows.filter((r) => r.token_id % 2 === 1).every((r) => r.snap_block === SNAP + 50 && r.status === 'ledger-behind')).toBe(true);
  });

  it('does nothing when no token has a snapshot yet', async () => {
    await seedToken(1);
    await seedSummary(1, { snapBlock: null, supply: null, ledger: 0, time: null });
    expect(await runHistoryPass(env.DB, NOW)).toEqual({ ran: false });
    expect(await proofRows()).toEqual([]);
  });
});
