/// <reference path="../collector/worker-configuration.d.ts" />
import { describe, it, expect } from 'vitest';
import { buildTokenSeries, buildSiteSeries } from '../collector/src/token-series.js';
import { siteAggregates, tokenFigures } from '../collector/src/site-aggregates.js';
import type { HistoryStatus } from '../collector/src/history-proof.js';
import type { HistoryJson, SiteAggregatesJson, SiteSeriesJson, TokenFiguresJson, TokenSeriesJson } from '../api/src/reads.js';

// The collector writes these JSON rows and the api reads them through its own restated types
// (api/src/reads.ts cannot import token-series.ts without pulling collector code into the public
// worker). The assignments below fail `npx tsc --noEmit` if the two shapes drift, and the
// assertions fail if a field is renamed at runtime.
describe('daily series JSON: what the collector writes is what the api reads', () => {
  it('token and site series match the api types', () => {
    const series = buildTokenSeries({
      token_id: 1, decimals: 0, builtDay: '2026-07-02', ledger_as_of_block: 3 * 36_000,
      days: [{ day: '2026-07-02', block: 2 * 36_000 + 5 }],
      buckets: [{ bucket: 1, net: 7n }],
      tokenDays: [], gaps: [{ from_block: 1, to_block: 2 }],
    });
    const asApi: TokenSeriesJson = series;
    const parsed = JSON.parse(JSON.stringify(asApi)) as TokenSeriesJson;
    expect(Object.keys(parsed).sort()).toEqual(['built_day', 'gaps', 'multiplier_from', 'points', 'token_id']);
    expect(parsed.points[0]).toEqual(['2026-07-02', 2 * 36_000 - 1, '7', 7, null]);

    const site: SiteSeriesJson = buildSiteSeries('2026-07-02', [{ address: '0xA', points: series.points }], []);
    expect(Object.keys(JSON.parse(JSON.stringify(site))).sort()).toEqual(['built_day', 'sparklines', 'total_usd']);
  });
});

// Compile-time guards (checked by `npx tsc --noEmit`): the api restates these collector types.
describe('site JSON types: the api restatements match the collector', () => {
  it('figures, aggregates and the proof status agree', () => {
    const f: TokenFiguresJson = tokenFigures({
      ticker: 'ADBE', total_supply: '5000000000000000000', decimals: 18, price_answer: '40000000000',
      price_decimals: 8, price_updated_at: 1, price_paused: 0, supply_7d_ago: null, supply_30d_ago: null,
    });
    const a: SiteAggregatesJson = siteAggregates([f]);
    expect(Object.keys(f).sort()).toEqual(['change_30d_pct', 'change_7d_pct', 'price_paused', 'price_updated_at', 'price_usd', 'supply', 'ticker', 'usd']);
    expect(Object.keys(a).sort()).toEqual(['flat_7d', 'grew_7d', 'measured_7d', 'priced_tokens', 'shrank_7d', 'top_growing', 'top_shrinking', 'total_usd']);
    const toApi: HistoryJson['status'] = 'match' as HistoryStatus;
    const toCollector: HistoryStatus = 'match' as HistoryJson['status'];
    expect([toApi, toCollector]).toEqual(['match', 'match']);
  });
});
