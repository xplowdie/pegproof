/**
 * Pure builders for the daily series the pages chart. No D1 and no clock: history-proof.ts reads
 * the rows and stores what comes out.
 *
 * A day's point is the token's supply at the last bucket edge before that day's first block
 * (chain_days), so every point is an exact ledger figure at a published block. Shares use the
 * multiplier observed that day (token_days); before the first observation the earliest observed
 * multiplier is used and multiplier_from says from which day it was observed. USD exists only for
 * a day with an unpaused price: raw supply times the per-token price, as in site-aggregates.ts.
 */
import { BUCKET_BLOCKS } from './materialize.js';
import { scaled } from './site-aggregates.js';

export const MAX_SERIES_POINTS = 400;
export const SPARKLINE_POINTS = 30;

export interface DayBoundary {
  day: string;
  block: number;
}

export interface TokenDayRow {
  token_id: number;
  day: string;
  ui_multiplier: string | null;
  price_answer: string | null;
  price_decimals: number | null;
  price_paused: number | null;
}

export interface BucketNet {
  bucket: number;
  net: bigint;
}

/** [day, block the figure is read at, raw token supply, shares, USD estimate or null] */
export type SeriesPoint = [string, number, string, number, number | null];

export interface TokenSeries {
  token_id: number;
  built_day: string;
  multiplier_from: string | null;
  points: SeriesPoint[];
  gaps: [number, number][];
}

export interface SiteSeries {
  built_day: string;
  sparklines: Record<string, number[]>;
  total_usd: [string, number, number][];
}

export interface TokenSeriesInput {
  token_id: number;
  decimals: number;
  builtDay: string;
  /** The token's materializer watermark: buckets are complete only up to this block. */
  ledger_as_of_block: number;
  days: readonly DayBoundary[];
  buckets: readonly BucketNet[];
  tokenDays: readonly TokenDayRow[];
  gaps: readonly { from_block: number; to_block: number }[];
}

const byDay = (a: { day: string }, b: { day: string }) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0);

function round(v: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

/** Keeps every k-th item counted back from the newest, so the newest is always kept. */
export function downsample<T>(items: readonly T[], max: number): T[] {
  if (items.length <= max) return [...items];
  const step = Math.ceil(items.length / max);
  const out: T[] = [];
  for (let i = items.length - 1; i >= 0; i -= step) out.push(items[i]);
  return out.reverse();
}

/** Only a non-negative integer string is a usable multiplier; anything else counts as not observed. */
const isMultiplier = (v: string | null): v is string => v !== null && /^\d+$/.test(v);

/** Every daily point, oldest first, before any downsampling. */
export function dailyPoints(input: TokenSeriesInput): SeriesPoint[] {
  const days = [...input.days].sort(byDay);
  const buckets = [...input.buckets].sort((a, b) => a.bucket - b.bucket);
  const tokenDays = [...input.tokenDays].sort(byDay);
  const observed = tokenDays.filter((d) => isMultiplier(d.ui_multiplier));
  const factsByDay = new Map(tokenDays.map((d) => [d.day, d]));

  const points: SeriesPoint[] = [];
  let cumulative = 0n;
  let bucketIndex = 0;
  let observedIndex = 0;
  let multiplier: string | null = observed[0]?.ui_multiplier ?? null;

  for (const d of days) {
    if (d.day > input.builtDay) break;
    const edge = Math.floor(d.block / BUCKET_BLOCKS);
    while (bucketIndex < buckets.length && buckets[bucketIndex].bucket < edge) {
      cumulative += buckets[bucketIndex].net;
      bucketIndex++;
    }
    if (edge * BUCKET_BLOCKS - 1 > input.ledger_as_of_block) break; // the ledger has not reached this edge
    if (bucketIndex === 0) continue; // no ledger activity before this day yet
    while (observedIndex < observed.length && observed[observedIndex].day <= d.day) {
      multiplier = observed[observedIndex].ui_multiplier;
      observedIndex++;
    }
    const sharesRaw = multiplier === null ? cumulative : (cumulative * BigInt(multiplier)) / 10n ** 18n;
    const facts = factsByDay.get(d.day);
    const usd =
      facts && facts.price_answer !== null && facts.price_decimals !== null && facts.price_paused !== 1
        ? round(scaled(cumulative.toString(), input.decimals) * scaled(facts.price_answer, facts.price_decimals), 2)
        : null;
    points.push([d.day, edge * BUCKET_BLOCKS - 1, cumulative.toString(), round(scaled(sharesRaw.toString(), input.decimals), 6), usd]);
  }

  return points;
}

export function buildTokenSeries(input: TokenSeriesInput, full: readonly SeriesPoint[] = dailyPoints(input)): TokenSeries {
  const observed = input.tokenDays.filter((d) => isMultiplier(d.ui_multiplier)).sort(byDay);
  return {
    token_id: input.token_id,
    built_day: input.builtDay,
    multiplier_from: observed[0]?.day ?? null,
    points: downsample(full, MAX_SERIES_POINTS),
    gaps: input.gaps.map((g) => [g.from_block, g.to_block]),
  };
}

export function buildSiteSeries(
  builtDay: string,
  tokens: readonly { address: string; points: readonly SeriesPoint[] }[],
  daily: readonly { day: string; total_usd: number; priced_tokens: number }[]
): SiteSeries {
  const sparklines: Record<string, number[]> = {};
  for (const t of tokens) sparklines[t.address.toLowerCase()] = t.points.slice(-SPARKLINE_POINTS).map((p) => p[3]);
  return {
    built_day: builtDay,
    sparklines,
    total_usd: daily.map((d) => [d.day, round(d.total_usd, 2), d.priced_tokens]),
  };
}
