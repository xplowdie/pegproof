/**
 * Pure figures behind the human interface: per-token USD estimate and supply change, and the
 * site-wide totals, movers and generated sentence. No D1, no clock - the materializer passes
 * rows in and stores what comes out, so every published number here is reproducible from the
 * summary rows alone.
 *
 * USD uses the Chainlink price PER TOKEN (the oracle folds the ui multiplier into the price), so
 * it is raw supply times price, never shares times price. Percent changes use raw supply, so a
 * multiplier adjustment moves no percentage - only minting and burning do.
 */

export const FLAT_BAND_PCT = 0.5;
const TOP_N = 3;

export interface SummaryInput {
  ticker: string;
  total_supply: string | null;
  decimals: number;
  price_answer: string | null;
  price_decimals: number | null;
  price_updated_at: number | null;
  price_paused: number | null;
  supply_7d_ago: string | null;
  supply_30d_ago: string | null;
}

export interface TokenFigures {
  ticker: string;
  supply: number | null;
  price_usd: number | null;
  price_updated_at: number | null;
  price_paused: boolean;
  usd: number | null;
  change_7d_pct: number | null;
  change_30d_pct: number | null;
}

export interface Mover {
  ticker: string;
  change_7d_pct: number;
}

export interface SiteAggregates {
  total_usd: number;
  priced_tokens: number;
  measured_7d: number;
  grew_7d: number;
  shrank_7d: number;
  flat_7d: number;
  top_growing: Mover[];
  top_shrinking: Mover[];
}

/** An integer amount string scaled by 10^decimals, keeping eight fractional digits exactly. */
export function scaled(raw: string, decimals: number): number {
  const v = BigInt(raw);
  const keep = 8;
  if (decimals <= keep) return Number(v) / 10 ** decimals;
  return Number(v / 10n ** BigInt(decimals - keep)) / 10 ** keep;
}

/** Percent change of raw supply, or null when there is nothing honest to compare. */
export function pctChange(now: string | null, before: string | null): number | null {
  if (now === null || before === null) return null;
  const n = BigInt(now);
  const b = BigInt(before);
  if (b === 0n || n === 0n) return null;
  return (Number(n - b) / Number(b)) * 100;
}

export function tokenFigures(s: SummaryInput): TokenFigures {
  const supply = s.total_supply === null ? null : scaled(s.total_supply, s.decimals);
  const price_usd =
    s.price_answer === null || s.price_decimals === null ? null : scaled(s.price_answer, s.price_decimals);
  const price_paused = s.price_paused === 1;
  const usd = supply !== null && price_usd !== null && !price_paused ? supply * price_usd : null;
  return {
    ticker: s.ticker,
    supply,
    price_usd,
    price_updated_at: s.price_updated_at,
    price_paused,
    usd,
    change_7d_pct: pctChange(s.total_supply, s.supply_7d_ago),
    change_30d_pct: pctChange(s.total_supply, s.supply_30d_ago),
  };
}

export function siteAggregates(figs: readonly TokenFigures[]): SiteAggregates {
  let total_usd = 0;
  let priced_tokens = 0;
  const measured: Mover[] = [];
  for (const f of figs) {
    if (f.usd !== null) {
      total_usd += f.usd;
      priced_tokens += 1;
    }
    if (f.change_7d_pct !== null) measured.push({ ticker: f.ticker, change_7d_pct: f.change_7d_pct });
  }
  const grew = measured.filter((m) => m.change_7d_pct > FLAT_BAND_PCT);
  const shrank = measured.filter((m) => m.change_7d_pct < -FLAT_BAND_PCT);
  return {
    total_usd,
    priced_tokens,
    measured_7d: measured.length,
    grew_7d: grew.length,
    shrank_7d: shrank.length,
    flat_7d: measured.length - grew.length - shrank.length,
    top_growing: [...grew].sort((a, b) => b.change_7d_pct - a.change_7d_pct).slice(0, TOP_N),
    top_shrinking: [...shrank].sort((a, b) => a.change_7d_pct - b.change_7d_pct).slice(0, TOP_N),
  };
}

const MINUS = '−';

/** A signed percentage to one decimal, as the homepage movers print it. */
function signedPct(v: number): string {
  return `${v < 0 ? MINUS : '+'}${Math.abs(v).toFixed(1)}%`;
}

/** The generated headline: the biggest rise and fall only. The grew / shrank / flat counts are
 * shown once, next to the distribution they describe. A fixed template, never free text. */
export function supplySentence(a: SiteAggregates, lead: string): string {
  if (a.measured_7d === 0) return 'Not enough history yet to compare supply week over week.';
  const up = a.top_growing[0];
  const down = a.top_shrinking[0];
  if (up && down) {
    return `${lead}, the biggest rise in supply was ${up.ticker} ${signedPct(up.change_7d_pct)} and the biggest fall ${down.ticker} ${signedPct(down.change_7d_pct)}.`;
  }
  if (up) return `${lead}, the biggest rise in supply was ${up.ticker} ${signedPct(up.change_7d_pct)}.`;
  if (down) return `${lead}, the biggest fall in supply was ${down.ticker} ${signedPct(down.change_7d_pct)}.`;
  return `${lead}, no token's supply moved by more than ${FLAT_BAND_PCT}% either way.`;
}
