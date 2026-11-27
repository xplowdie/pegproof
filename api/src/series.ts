/**
 * The two free, citable series routes: `GET /v1/series` (manifest) and `GET /v1/series/:param` (one
 * token's snapshot history). Outside `/api/v1/`, so the payment gate never matches them and the
 * free-route middleware (Cache API, guardian, limiter, ETag/CORS) applies. Each body carries a
 * `citation` block (envelope.ts's CitableEnvelope).
 *
 * D1 budget: the manifest is 1 statement, about two rows_read per token (readSeriesManifest); a
 * series is readTokenPageSummary plus readSnapshotSeries, capped at SERIES_LIMIT_MAX points, so
 * about 2 × 400 + a few rows at worst (test/series.test.ts measures it).
 */
import { Hono } from 'hono';
import type { Env } from './env.js';
import { buildEnvelope, errorJson, summaryFields, type CitableEnvelope, type Coverage, type Envelope } from './envelope.js';
import { candidateSummaries, isCanonicalTokenParam, unknownMessage } from './paid-routes.js';
import { queryLimit, readSeriesManifest, readSnapshotSeries, readTokenPageSummary, type HistoryJson, type SnapshotPointRow } from './reads.js';
import { resolveToken } from './resolve.js';
import { REGISTRY, type RegistryEntry } from './registry.gen.js';

export const SERIES_LIMIT_MAX = 400;

const CACHE_CONTROL = 'public, max-age=3600';

/** The clamped `limit` a request asks for (default: the max). index.ts's cache key uses it too. */
export function seriesLimit(url: URL): number {
  return queryLimit(url, SERIES_LIMIT_MAX, SERIES_LIMIT_MAX);
}

export interface SeriesPoint extends Omit<SnapshotPointRow, 'finalized'> {
  finalized: boolean;
}

const COVERAGE_RANK: Record<Coverage, number> = { complete: 0, partial: 1, gap: 2 };
const worstOf = (a: Coverage, b: Coverage): Coverage => (COVERAGE_RANK[a] >= COVERAGE_RANK[b] ? a : b);

function historyOf(r: { history_status: HistoryJson['status'] | null; history_diff: string | null; history_checked_at: string | null }): HistoryJson | null {
  return r.history_status === null || r.history_checked_at === null
    ? null
    : { status: r.history_status, diff: r.history_diff, checked_at: r.history_checked_at };
}

function citation(url: URL, what: string): CitableEnvelope<unknown>['citation'] {
  const canonical = `${url.origin}${url.pathname}`;
  const retrieved = new Date().toISOString().slice(0, 10);
  return {
    schema_version: '1',
    license: 'CC-BY-4.0',
    publisher: 'pegproof',
    canonical_url: canonical,
    cite_as: `pegproof, "${what}", retrieved ${retrieved} (UTC), ${canonical}`,
    methodology_url: `${url.origin}/methodology`,
    source: 'Figures are read directly from Robinhood Chain (chain ID 4663) event logs and contract calls.',
  };
}

function citable<T>(env: Envelope<T>, url: URL, what: string): Response {
  const body: CitableEnvelope<T> = { ...env, citation: citation(url, what) };
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': CACHE_CONTROL },
  });
}

/** `GET /v1/series` — every tracked token, from the materialized `public_token_summary` (1
 * statement, about two rows read per token). The envelope's own as-of fields describe the WEAKEST token
 * (lowest ledger watermark, worst coverage), so the envelope never claims more than every entry
 * supports; each entry carries its own exact figures. `state_as_of_*` are null here: they describe
 * one token's balance, and `data` is about many. */
export async function manifestRoute(env: Env, url: URL): Promise<Response> {
  const rows = (await readSeriesManifest(env.DB)).sort((a, b) => (a.ticker < b.ticker ? -1 : a.ticker > b.ticker ? 1 : 0));
  const data = rows.map((r) => ({
    ticker: r.ticker,
    address: r.address,
    state_as_of_block: r.state_as_of_block,
    state_as_of_time: r.state_as_of_time,
    ledger_coverage: { h24: r.ledger_coverage_24h, d7: r.ledger_coverage_7d },
    events_24h: r.events_24h,
    events_7d: r.events_7d,
    flags: JSON.parse(r.flags) as string[],
    history: historyOf(r),
  }));
  return citable(
    buildEnvelope(data, {
      ledger_as_of_block: rows.length ? Math.min(...rows.map((r) => r.ledger_as_of_block)) : 0,
      ledger_coverage: rows.reduce(
        (acc, r) => ({ h24: worstOf(acc.h24, r.ledger_coverage_24h), d7: worstOf(acc.d7, r.ledger_coverage_7d) }),
        { h24: 'complete' as Coverage, d7: 'complete' as Coverage }
      ),
    }),
    url,
    'Index of tracked tokenized-stock supply series'
  );
}

/** `GET /v1/series/:param` — one token's snapshot history, newest first, at most `limit` points.
 * Resolution and its non-token branches match the paid routes (resolve.ts, 0 D1 reads): unknown
 * -> 404 `{error}` with suggestions, impostor -> 404 (no history is tracked for one), ambiguous
 * ticker -> 200 with `data.candidates[]`. A real token with no materialized summary row yet
 * answers 200 with an empty series, never a 404. `finalized` is surfaced on every point and never
 * filtered: a non-finalized snapshot can still change, and a citer must be able to see that. */
export async function seriesRoute(
  env: Env,
  param: string,
  url: URL,
  entries: readonly RegistryEntry[] = REGISTRY
): Promise<Response> {
  const limit = seriesLimit(url);
  // A non-canonical param (`ADBE%0A`) is unknown before resolution: resolveToken trims, and the
  // variant would otherwise be a Cache API key of its own that reads D1.
  if (!isCanonicalTokenParam(param)) return errorJson(unknownMessage(param, []), 404);
  const resolution = resolveToken(param, entries);

  if (resolution.kind === 'unknown') return errorJson(unknownMessage(param, resolution.suggestions), 404);
  if (resolution.kind === 'candidates') {
    return citable(buildEnvelope({ candidates: candidateSummaries(resolution.candidates) }), url, `Ambiguous ticker "${param}"`);
  }
  if (resolution.kind === 'impostor') {
    return errorJson(`"${param}" is a known impostor with no balance history tracked by this project.`, 404);
  }

  const entry = resolution.entry;
  const summary = await readTokenPageSummary(env.DB, entry.address);
  const what = `Supply snapshots of ${entry.ticker} (${entry.address})`;
  if (!summary) {
    return citable(buildEnvelope({ ticker: entry.ticker, address: entry.address, points: [] as SeriesPoint[], history: null }), url, what);
  }

  const rows = await readSnapshotSeries(env.DB, summary.token_id, limit);
  const points: SeriesPoint[] = rows.map((r) => ({ ...r, finalized: r.finalized === 1 }));

  return citable(
    buildEnvelope({ ticker: summary.ticker, address: summary.address, points, history: historyOf(summary) }, summaryFields(summary)),
    url,
    what
  );
}

export const seriesApp = new Hono<{ Bindings: Env }>();
seriesApp.get('/v1/series', (c) => manifestRoute(c.env, new URL(c.req.url)));
seriesApp.get('/v1/series/:param', (c) => seriesRoute(c.env, c.req.param('param'), new URL(c.req.url)));
