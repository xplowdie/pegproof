/** CSV bodies for the data pages. Raw integers stay exact as text; the token list's shares go
 * through plainUnits, while the series' shares and USD columns carry the materializer's float
 * values as stored. */
import type { SiteSnapshotToken, TokenSeriesJson } from '../reads.js';
import { entryForAddress } from '../resolve.js';
import { plainUnits, sharesRaw } from './format.js';

type Cell = string | number | null | undefined;

const PLAIN_NUMERAL = /^-?\d+(\.\d+)?$/;

function cell(v: Cell): string {
  if (v === null || v === undefined) return '';
  let s = String(v);
  // A text cell a spreadsheet would read as a formula gets a leading apostrophe; numerals stay exact.
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s) && !PLAIN_NUMERAL.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(rows: readonly (readonly Cell[])[]): string {
  return rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

export function csvResponse(body: string, filename: string): Response {
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename.replace(/[^A-Za-z0-9._-]/g, '_')}"`,
      'Cache-Control': 'public, max-age=300',
    },
  });
}

export function tokensCsv(tokens: readonly SiteSnapshotToken[]): string {
  const header = ['ticker', 'name', 'address', 'token_supply_raw', 'ui_multiplier', 'shares', 'price_usd', 'price_updated_at', 'usd_estimate', 'change_7d_pct', 'state_as_of_block', 'state_as_of_time', 'full_history'];
  const rows = tokens.map((t) => {
    const entry = entryForAddress(t.address);
    const decimals = entry?.decimals ?? 18;
    const shares = t.total_supply === null ? null : plainUnits(sharesRaw(t.total_supply, t.ui_multiplier), decimals);
    const updated = t.figures?.price_updated_at;
    return [
      t.ticker, entry?.name ?? t.ticker, t.address, t.total_supply, t.ui_multiplier, shares,
      t.figures?.price_usd ?? null, updated == null ? null : new Date(updated * 1000).toISOString(),
      t.figures?.usd ?? null, t.figures?.change_7d_pct ?? null,
      t.state_as_of_block, t.state_as_of_time, t.history?.status ?? null,
    ];
  });
  return toCsv([header, ...rows]);
}

export function seriesCsv(series: TokenSeriesJson | null): string {
  const header = ['day', 'block', 'token_supply_raw', 'shares', 'usd_estimate'];
  return toCsv([header, ...(series?.points ?? []).map((p) => [p[0], p[1], p[2], p[3], p[4]])]);
}
