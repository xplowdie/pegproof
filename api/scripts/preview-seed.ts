/**
 * Preview data for a LOCAL D1 database: prints SQL that fills every table the human pages read
 * (site snapshot and series, token summaries, events, history proofs, daily series, two weekly
 * reports) with made-up, deterministic figures for every registry token, so each page can be
 * viewed with `wrangler dev` without production data. Never apply it to the remote database.
 *
 *   npx tsx scripts/preview-seed.ts [--clean] > .wrangler/preview-seed.sql
 *   split -C 250000 .wrangler/preview-seed.sql .wrangler/preview-seed.part-
 *   for f in .wrangler/preview-seed.part-*; do npx wrangler d1 execute pegproof --local --file="$f"; done
 *
 * The parts are applied one by one because a single 1.2 MB file crashes the local workerd. The first
 * statement refuses any database that holds collector data (balance_snapshots rows), so pointing
 * this at production by mistake stops before anything is cleared.
 *
 * Without --clean, JNJ carries an open integrity finding and ADBE's full history does not
 * reconcile, so the amber states can be seen; --clean makes every check pass.
 *
 * Local D1 rejects a statement over 100 KB, so a large JSON value is written in pieces: an INSERT
 * with the first piece, then UPDATEs that append the rest.
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export interface RegistryToken {
  ticker: string;
  address: string;
  decimals: number;
}

export interface SeedOptions {
  clean: boolean;
}

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const AS_OF_BLOCK = 64_000_000;
const BLOCKS_PER_DAY = 864_000;
const SERIES_DAYS = 40;
const PIECE_CHARS = 60_000;
const MULTIPLIER_ONE = '1000000000000000000';
const ZERO = '0x0000000000000000000000000000000000000000';
const TREASURY = '0x1111111111111111111111111111111111111111';
const HOLDER = '0x2222222222222222222222222222222222222222';
const REDEMPTION = '0x3333333333333333333333333333333333333333';
const KINDS = ['issue', 'mint', 'redeem', 'burn'] as const;

/** Children first: tokens is referenced by every other table filled here. */
const CLEARED_TABLES = [
  'public_weekly_reports',
  'public_site_series',
  'public_site_snapshot',
  'public_token_series',
  'token_history_proof',
  'events',
  'public_token_summary',
  'tokens',
];

const SUMMARY_COLUMNS = [
  'token_id', 'ticker', 'address', 'state_as_of_block', 'state_as_of_time', 'total_supply', 'treasury_balance',
  'ui_multiplier', 'ledger_as_of_block', 'ledger_coverage_24h', 'ledger_coverage_7d', 'events_24h', 'events_7d',
  'flags', 'price_answer', 'price_decimals', 'price_updated_at', 'price_paused', 'supply_7d_ago', 'supply_30d_ago',
  'issues_24h', 'redeems_24h', 'net_supply_24h', 'issues_7d', 'redeems_7d', 'net_supply_7d', 'updated_at',
];

const WEEKS = [
  { week: '2026-w39', close: '2026-09-26T00:00:00.000Z', ending: 'Friday 25 September 2026', blocksBack: 12 * BLOCKS_PER_DAY },
  { week: '2026-w40', close: '2026-10-03T00:00:00.000Z', ending: 'Friday 2 October 2026', blocksBack: 5 * BLOCKS_PER_DAY },
] as const;

export function loadRegistryTokens(): RegistryToken[] {
  const file = new URL('../public/registry.json', import.meta.url);
  return (JSON.parse(readFileSync(file, 'utf8')) as { tokens: RegistryToken[] }).tokens;
}

const sq = (s: string): string => `'${s.replace(/'/g, "''")}'`;
const lit = (v: string | number | null): string => (v === null ? 'NULL' : typeof v === 'number' ? String(v) : sq(v));
const iso = (ms: number): string => new Date(ms).toISOString();
const day = (ms: number): string => iso(ms).slice(0, 10);

/** A raw amount in whole units, to two decimals, for the JSON fields that carry plain numbers. */

/**
 * Robinhood's record of use with the counts read on 2026-11-18 (the collector's control-record.ts
 * shape). The blocked accounts are placeholders; the counts, dates and the role contracts are real.
 */
function controlRecord(readAt: string) {
  const ref = (block: number, time: string) => ({ block, time, tx: '0x' + block.toString(16).padStart(64, '0') });
  const placeholder = (i: number) => '0x' + (0xb10c000 + i).toString(16).padStart(40, '0');
  const contract = '0x23e56dfe325da9de90f6e2b1e6f3f5cff76e34c8';
  return {
    registry: '0xe10b6f6b275de231345c20d14ab812db62151b00',
    since_block: 7_662,
    read_through_block: AS_OF_BLOCK,
    read_at: readAt,
    complete: true,
    blocked: {
      events: 247,
      addresses: 178,
      unblocked: 3,
      still_blocked: Array.from({ length: 175 }, (_, i) => ({ account: placeholder(i), at: ref(43_543 + i, '2026-06-08T20:01:33.000Z') })),
      still_blocked_count: 175,
      last: ref(104_000_000, '2026-11-02T21:03:00.000Z'),
      days: [
        { day: '2026-11-02', blocked: 1, unblocked: 0, txs: [ref(104_000_000, '').tx], more: 0 },
        { day: '2026-06-08', blocked: 246, unblocked: 3, txs: Array.from({ length: 10 }, (_, i) => ref(43_543 + i, '').tx), more: 236 },
      ],
    },
    paused: { count: 1, uses: [{ paused: ref(611_101, '2026-06-30T17:01:41.000Z'), unpaused: ref(611_243, '2026-06-30T17:02:50.000Z') }] },
    code: { changes: 0, implementation: '0xb35490d6f9163de4f80d88dc75c3516eb64c5ae2', last_change: null },
    roles: {
      granted: 20,
      revoked: 3,
      changes: [
        { role: 'BURNER_ROLE', account: contract, granted: true, at: ref(111_198_347, '2026-11-10T21:33:00.000Z') },
        { role: 'MINTER_ROLE', account: contract, granted: true, at: ref(111_198_217, '2026-11-10T21:32:00.000Z') },
        { role: 'DEFAULT_ADMIN_ROLE', account: '0xd6f8378f8e440c65f8382f5f2728c78dfd55b66d', granted: true, at: ref(7_802, '2026-05-21T22:51:00.000Z') },
        { role: 'DEFAULT_ADMIN_ROLE', account: '0x074377a78a9710a1d47244f89797718b4f491279', granted: true, at: ref(7_662, '2026-05-21T22:16:00.000Z') },
      ],
    },
    burns: { total: 119_209, from_own: 119_209, since_block: 144_211, through_block: AS_OF_BLOCK, counted_on: readAt.slice(0, 10), counted_at: readAt, other_accounts: [] },
  };
}

function toNumber(raw: bigint, decimals: number): number {
  return Number((raw * 100n) / 10n ** BigInt(decimals)) / 100;
}

interface SeedRow {
  id: number;
  token: RegistryToken;
  supply: bigint;
  multiplier: string;
  price: number | null;
  change: number | null;
  flags: string[];
  history: 'match' | 'mismatch';
}

function seedRows(tokens: readonly RegistryToken[], opts: SeedOptions): SeedRow[] {
  return tokens.map((token, i) => {
    const unit = 10n ** BigInt(token.decimals);
    const whole = BigInt(1_000 + ((i * 7_919) % 2_500_000));
    const frac = (BigInt((i * 104_729) % 1_000_000) * unit) / 1_000_000n;
    return {
      id: i + 1,
      token,
      supply: whole * unit + frac,
      multiplier: i % 17 === 0 ? '1020000000000000000' : MULTIPLIER_ONE,
      price: i % 5 === 0 || token.ticker === 'NVDA' ? 20 + ((i * 37) % 480) + 0.25 : null,
      change: i % 4 === 3 ? null : (((i * 13) % 41) - 20) / 4,
      flags: !opts.clean && token.ticker === 'JNJ' ? ['r0b_divergence'] : [],
      history: !opts.clean && token.ticker === 'ADBE' ? 'mismatch' : 'match',
    };
  });
}

function siteToken(r: SeedRow, now: number) {
  const supply = toNumber(r.supply, r.token.decimals);
  return {
    token_id: r.id,
    ticker: r.token.ticker,
    address: r.token.address,
    state_as_of_block: AS_OF_BLOCK,
    state_as_of_time: iso(now - 5 * MIN),
    total_supply: r.supply.toString(),
    treasury_balance: '0',
    ui_multiplier: r.multiplier,
    ledger_as_of_block: AS_OF_BLOCK,
    ledger_coverage_24h: 'complete',
    ledger_coverage_7d: 'complete',
    events_24h: r.id % 6,
    events_7d: r.id % 23,
    flags: r.flags,
    figures: {
      ticker: r.token.ticker,
      supply,
      price_usd: r.price,
      price_updated_at: r.price === null ? null : Math.floor((now - HOUR) / 1000),
      price_paused: false,
      usd: r.price === null ? null : supply * r.price,
      change_7d_pct: r.change,
      change_30d_pct: null,
    },
    history: { status: r.history, diff: r.history === 'match' ? '0' : '-5000000000000000000', checked_at: iso(now - 20 * MIN) },
  };
}

type SiteToken = ReturnType<typeof siteToken>;

function aggregates(site: readonly SiteToken[]) {
  const priced = site.flatMap((t) => (t.figures.usd === null ? [] : [t.figures.usd]));
  const measured = site.flatMap((t) => (t.figures.change_7d_pct === null ? [] : [{ ticker: t.ticker, change_7d_pct: t.figures.change_7d_pct }]));
  const grew = measured.filter((m) => m.change_7d_pct > 0.5);
  const shrank = measured.filter((m) => m.change_7d_pct < -0.5);
  return {
    total_usd: priced.reduce((s, v) => s + v, 0),
    priced_tokens: priced.length,
    measured_7d: measured.length,
    grew_7d: grew.length,
    shrank_7d: shrank.length,
    flat_7d: measured.length - grew.length - shrank.length,
    top_growing: [...grew].sort((a, b) => b.change_7d_pct - a.change_7d_pct).slice(0, 5),
    top_shrinking: [...shrank].sort((a, b) => a.change_7d_pct - b.change_7d_pct).slice(0, 5),
  };
}

function summaryInsert(r: SeedRow, now: number, asOfTime: string): string {
  const one = 10n ** 18n;
  const values: (string | number | null)[] = [
    r.id, r.token.ticker, r.token.address, AS_OF_BLOCK, asOfTime, r.supply.toString(), '0', r.multiplier, AS_OF_BLOCK,
    'complete', 'complete', r.id % 6, r.id % 23, JSON.stringify(r.flags),
    r.price === null ? null : String(Math.round(r.price * 1e8)),
    r.price === null ? null : 8,
    r.price === null ? null : Math.floor((now - HOUR) / 1000),
    r.price === null ? null : 0,
    r.change === null ? null : ((r.supply * 1000n) / BigInt(Math.round(1000 + r.change * 10))).toString(),
    null,
    r.id % 4, r.id % 3, (BigInt((r.id % 4) - (r.id % 3)) * one).toString(),
    r.id % 9, r.id % 7, (BigInt((r.id % 9) - (r.id % 7)) * one).toString(),
    asOfTime,
  ];
  return `INSERT INTO public_token_summary (${SUMMARY_COLUMNS.join(', ')}) VALUES (${values.map(lit).join(', ')})`;
}

function eventInsert(r: SeedRow, k: number): string {
  const kind = KINDS[k % KINDS.length];
  const [from, to] = kind === 'issue' ? [TREASURY, HOLDER] : kind === 'mint' ? [ZERO, TREASURY] : kind === 'redeem' ? [HOLDER, REDEMPTION] : [HOLDER, ZERO];
  const values = [r.id, AS_OF_BLOCK - k * 1_000, `0x${'ab'.repeat(32)}`, `0x${(k + 1).toString(16).padStart(64, '0')}`, 0, from, to, `${k + 1}000000000000000000`, kind];
  return `INSERT INTO events (token_id, block, block_hash, tx_hash, log_index, from_addr, to_addr, value, kind) VALUES (${values.map(lit).join(', ')})`;
}

function tokenSeries(r: SeedRow, now: number) {
  const points: [string, number, string, number, number | null][] = [];
  for (let k = 0; k < SERIES_DAYS; k++) {
    const age = SERIES_DAYS - k;
    const supply = (r.supply * BigInt(1000 - age)) / 1000n;
    const shares = toNumber((supply * BigInt(r.multiplier)) / 10n ** 18n, r.token.decimals);
    const usd = r.price === null ? null : toNumber(supply, r.token.decimals) * r.price;
    points.push([day(now - age * DAY), AS_OF_BLOCK - age * BLOCKS_PER_DAY, supply.toString(), shares, usd]);
  }
  // One unresolved ledger gap on ADBE, so the hatched band can be seen.
  const gaps: [number, number][] = r.token.ticker === 'ADBE' ? [[points[10][1] + 1, points[13][1] - 1]] : [];
  return { token_id: r.id, built_day: day(now), multiplier_from: points[0][0], points, gaps };
}

function siteSeries(rows: readonly SeedRow[], agg: ReturnType<typeof aggregates>, now: number) {
  const sparklines: Record<string, number[]> = {};
  for (const r of rows) {
    sparklines[r.token.address.toLowerCase()] = Array.from({ length: 30 }, (_, k) => toNumber((r.supply * BigInt(970 + k + ((k * (r.id % 7)) % 5))) / 1000n, r.token.decimals));
  }
  const total_usd = Array.from({ length: SERIES_DAYS }, (_, k): [string, number, number] => {
    const age = SERIES_DAYS - k;
    return [day(now - age * DAY), (agg.total_usd * (1000 - age)) / 1000, agg.priced_tokens];
  });
  return { built_day: day(now), sparklines, total_usd };
}

export function previewSeedSql(now: number, tokens: readonly RegistryToken[], opts: SeedOptions): string {
  const out: string[] = [];
  const emit = (sql: string): void => {
    out.push(`${sql};`);
  };
  const insertJson = (table: string, key: [string, string | number], json: string, extra: [string, string | number | null][]): void => {
    const pieces: string[] = [];
    for (let i = 0; i < json.length; i += PIECE_CHARS) pieces.push(json.slice(i, i + PIECE_CHARS));
    const cols = [key[0], 'json', ...extra.map(([c]) => c)];
    const vals = [lit(key[1]), sq(pieces[0] ?? ''), ...extra.map(([, v]) => lit(v))];
    emit(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${vals.join(', ')})`);
    for (const piece of pieces.slice(1)) emit(`UPDATE ${table} SET json = json || ${sq(piece)} WHERE ${key[0]} = ${lit(key[1])}`);
  };

  // A preview database never holds collector snapshots; production always does. json() on text that
  // is not JSON raises an error, evaluated only when a row exists, so the file stops right here.
  emit(`SELECT json('refusing: this database holds collector data, it is not a local preview database') FROM balance_snapshots LIMIT 1`);
  for (const table of CLEARED_TABLES) emit(`DELETE FROM ${table}`);

  const rows = seedRows(tokens, opts);
  const asOfTime = iso(now - 5 * MIN);
  const site = rows.map((r) => siteToken(r, now));
  const agg = aggregates(site);
  const mismatch = rows.filter((r) => r.history === 'mismatch').length;
  const checkedAt = iso(now - 20 * MIN);
  const history = {
    total: rows.length, match: rows.length - mismatch, mismatch, ledger_behind: 0, checked_at: checkedAt,
    oldest_checked_at: checkedAt, oldest_snap_block: AS_OF_BLOCK, newest_snap_block: AS_OF_BLOCK,
  };
  const sentence = `Over the last 7 days, ${agg.shrank_7d} of ${agg.measured_7d} tokenized securities shrank in supply and ${agg.grew_7d} grew.`;
  const control = controlRecord(asOfTime);

  for (const r of rows) {
    emit(`INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (${[r.id, r.token.address, r.token.ticker, r.token.decimals, 'treasury', '[]'].map(lit).join(', ')})`);
  }
  for (const r of rows) emit(summaryInsert(r, now, asOfTime));
  for (const r of rows) {
    const diff = r.history === 'match' ? '0' : '-5000000000000000000';
    emit(`INSERT INTO token_history_proof (token_id, snap_block, net, total_supply, diff, status, checked_at) VALUES (${[r.id, AS_OF_BLOCK, null, r.supply.toString(), diff, r.history, iso(now - 20 * MIN)].map(lit).join(', ')})`);
  }
  const nvda = rows.find((r) => r.token.ticker === 'NVDA');
  if (nvda) for (let k = 0; k < 12; k++) emit(eventInsert(nvda, k));
  for (const r of rows) insertJson('public_token_series', ['token_id', r.id], JSON.stringify(tokenSeries(r, now)), [['built_day', day(now)]]);
  insertJson(
    'public_site_snapshot',
    ['id', 1],
    JSON.stringify({ as_of_time: asOfTime, as_of_block: AS_OF_BLOCK, last_event_block: AS_OF_BLOCK, tokens: site, aggregates: agg, sentence, history, control }),
    [['as_of_time', asOfTime], ['as_of_block', AS_OF_BLOCK]]
  );
  insertJson('public_site_series', ['id', 1], JSON.stringify(siteSeries(rows, agg, now)), [['built_day', day(now)]]);
  for (const w of WEEKS) {
    const close = Date.parse(w.close);
    const frozenAt = iso(close + 70 * MIN);
    const report = {
      week: w.week,
      close_time: w.close,
      read_at_block: AS_OF_BLOCK - w.blocksBack,
      read_at_time: iso(close + 65 * MIN),
      frozen_at: frozenAt,
      ledger_complete: true,
      sentence: `In the market week ending ${w.ending}, ${agg.shrank_7d} of ${agg.measured_7d} tokenized securities shrank in supply and ${agg.grew_7d} grew.`,
      aggregates: agg,
      tokens: site,
    };
    insertJson('public_weekly_reports', ['week', w.week], JSON.stringify(report), [
      ['closing_block', AS_OF_BLOCK - w.blocksBack],
      ['ledger_complete', 1],
      ['frozen_at', frozenAt],
      ['supersedes', null],
    ]);
  }
  return `${out.join('\n')}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(previewSeedSql(Date.now(), loadRegistryTokens(), { clean: process.argv.includes('--clean') }));
}
