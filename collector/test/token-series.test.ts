import { describe, it, expect } from 'vitest';
import { buildTokenSeries, dailyPoints, buildSiteSeries, downsample, MAX_SERIES_POINTS, SPARKLINE_POINTS } from '../src/token-series.js';
import { BUCKET_BLOCKS } from '../src/materialize.js';

const BB = BUCKET_BLOCKS;
const days = [
  { day: '2026-07-01', block: 2 * BB + 5 }, // edge 2: nothing below it yet for this token
  { day: '2026-07-02', block: 4 * BB + 5 }, // edge 4: bucket 3
  { day: '2026-07-03', block: 6 * BB + 5 }, // edge 6: buckets 3..5
  { day: '2026-07-04', block: 8 * BB + 5 }, // edge 8: buckets 3..7
];
const buckets = [
  { bucket: 3, net: 100n },
  { bucket: 5, net: 50n },
  { bucket: 7, net: -30n },
  { bucket: 9, net: 1000n }, // after the last day boundary
];
const MULT_2 = '2000000000000000000';

describe('buildTokenSeries', () => {
  const base = { token_id: 1, decimals: 0, builtDay: '2026-07-04', ledger_as_of_block: Number.MAX_SAFE_INTEGER, days, buckets, tokenDays: [], gaps: [] };

  it('reads each day at the last bucket edge before its first block and skips days before any activity', () => {
    const s = buildTokenSeries(base);
    expect(s.points.map((p) => [p[0], p[1], p[2]])).toEqual([
      ['2026-07-02', 4 * BB - 1, '100'],
      ['2026-07-03', 6 * BB - 1, '150'],
      ['2026-07-04', 8 * BB - 1, '120'],
    ]);
    expect(s.multiplier_from).toBeNull(); // no multiplier ever observed: shares equal token supply
    expect(s.points.map((p) => p[3])).toEqual([100, 150, 120]);
    expect(s.points.every((p) => p[4] === null)).toBe(true);
  });

  it('uses the earliest observed multiplier before it was first observed, and says from when', () => {
    const s = buildTokenSeries({
      ...base,
      tokenDays: [{ token_id: 1, day: '2026-07-03', ui_multiplier: MULT_2, price_answer: null, price_decimals: null, price_paused: null }],
    });
    expect(s.multiplier_from).toBe('2026-07-03');
    expect(s.points.map((p) => p[3])).toEqual([200, 300, 240]);
  });

  it('carries the latest observed multiplier forward', () => {
    const s = buildTokenSeries({
      ...base,
      tokenDays: [
        { token_id: 1, day: '2026-07-02', ui_multiplier: MULT_2, price_answer: null, price_decimals: null, price_paused: null },
        { token_id: 1, day: '2026-07-04', ui_multiplier: '1000000000000000000', price_answer: null, price_decimals: null, price_paused: null },
      ],
    });
    expect(s.points.map((p) => p[3])).toEqual([200, 300, 120]);
  });

  it('has a USD point only on a day with an unpaused price, raw supply times the per-token price', () => {
    const s = buildTokenSeries({
      ...base,
      tokenDays: [
        { token_id: 1, day: '2026-07-03', ui_multiplier: MULT_2, price_answer: '250000000', price_decimals: 8, price_paused: 0 },
        { token_id: 1, day: '2026-07-04', ui_multiplier: MULT_2, price_answer: '250000000', price_decimals: 8, price_paused: 1 },
      ],
    });
    expect(s.points.map((p) => p[4])).toEqual([null, 375, null]); // 150 tokens × $2.50, paused day has none
  });

  it('never includes a day after the build day, and keeps the unresolved gaps', () => {
    const s = buildTokenSeries({ ...base, builtDay: '2026-07-03', gaps: [{ from_block: 10, to_block: 20 }] });
    expect(s.points.map((p) => p[0])).toEqual(['2026-07-02', '2026-07-03']);
    expect(s.gaps).toEqual([[10, 20]]);
  });

  it('is bounded at MAX_SERIES_POINTS and always keeps the newest point', () => {
    const many = Array.from({ length: 1000 }, (_, i) => ({ day: `d${String(i).padStart(4, '0')}`, block: (i + 2) * BB }));
    const s = buildTokenSeries({ ...base, builtDay: 'd9999', days: many, buckets: [{ bucket: 0, net: 1n }] });
    expect(s.points.length).toBeLessThanOrEqual(MAX_SERIES_POINTS);
    expect(s.points[s.points.length - 1][0]).toBe('d0999');
  });
});

describe('buildTokenSeries: ledger watermark, multipliers', () => {
  const base = { token_id: 1, decimals: 0, builtDay: '2026-07-04', ledger_as_of_block: Number.MAX_SAFE_INTEGER, days, buckets, tokenDays: [], gaps: [] };

  it('emits no point past the ledger watermark and leaves the earlier points unchanged', () => {
    const all = buildTokenSeries(base).points;
    const cut = buildTokenSeries({ ...base, ledger_as_of_block: 6 * BB - 1 }).points; // edge 6 is read at block 6*BB-1: still covered
    expect(cut).toEqual(all.slice(0, 2));
    const earlier = buildTokenSeries({ ...base, ledger_as_of_block: 6 * BB - 2 }).points;
    expect(earlier).toEqual(all.slice(0, 1));
  });

  it('treats a malformed multiplier as not observed', () => {
    const bad = (day: string, m: string) => ({ token_id: 1, day, ui_multiplier: m, price_answer: null, price_decimals: null, price_paused: null });
    const s = buildTokenSeries({ ...base, tokenDays: [bad('2026-07-02', 'garbage'), bad('2026-07-03', '-5'), bad('2026-07-04', MULT_2)] });
    expect(s.multiplier_from).toBe('2026-07-04');
    expect(s.points.map((p) => p[3])).toEqual([200, 300, 240]);
  });
});

describe('sparklines span the last days, not the downsampled points', () => {
  it('uses the full daily list when there are more than MAX_SERIES_POINTS days', () => {
    const many = Array.from({ length: 1000 }, (_, i) => ({ day: `d${String(i).padStart(4, '0')}`, block: (i + 2) * BB }));
    const input = { token_id: 1, decimals: 0, builtDay: 'd9999', ledger_as_of_block: Number.MAX_SAFE_INTEGER, days: many, buckets: [{ bucket: 0, net: 1n }, { bucket: 500, net: 10n }], tokenDays: [], gaps: [] };
    const points = dailyPoints(input);
    expect(points.length).toBe(1000);
    const series = buildTokenSeries(input, points);
    const site = buildSiteSeries('d9999', [{ address: '0xA', points }], []);
    expect(site.sparklines['0xa'].length).toBe(SPARKLINE_POINTS);
    // the last 30 days: day 969..999, ending after bucket 500's 10 joined the supply
    expect(site.sparklines['0xa']).toEqual(points.slice(-SPARKLINE_POINTS).map((p) => p[3]));
    expect(series.points.length).toBeLessThan(points.length);
    expect(series.points[series.points.length - 2][0]).not.toBe('d0998');
  });
});

describe('downsample', () => {
  it('returns short input unchanged and long input at most max long, newest last', () => {
    expect(downsample([1, 2, 3], 5)).toEqual([1, 2, 3]);
    const out = downsample(Array.from({ length: 10 }, (_, i) => i), 4);
    expect(out.length).toBeLessThanOrEqual(4);
    expect(out[out.length - 1]).toBe(9);
  });
});

describe('buildSiteSeries', () => {
  it('keys sparklines by lower-case address with the last SPARKLINE_POINTS shares, and keeps the daily totals', () => {
    const points = dailyPoints({ token_id: 1, decimals: 0, builtDay: '2026-07-04', ledger_as_of_block: Number.MAX_SAFE_INTEGER, days, buckets, tokenDays: [], gaps: [] });
    const site = buildSiteSeries('2026-07-04', [{ address: '0xABC', points }], [{ day: '2026-07-04', total_usd: 12.345, priced_tokens: 3 }]);
    expect(site.built_day).toBe('2026-07-04');
    expect(site.sparklines['0xabc']).toEqual([100, 150, 120]);
    expect(SPARKLINE_POINTS).toBe(30);
    expect(site.total_usd).toEqual([['2026-07-04', 12.35, 3]]);
  });
});
