/**
 * The weekly reports: the list, one frozen report, and the "not published" answer for a week that
 * has none. A frozen report is rendered from its stored payload only, so the page shows exactly
 * what was frozen, never today's figures.
 */
import type { ReportListRow, ReportRow } from '../reads.js';
import { escapeHtml, formatUtc, renderLayout, tokenHref } from './layout.js';
import { renderVerdictBox } from './components.js';
import { decimalsOf, renderMovers, renderSharesCell, renderUsdCompact, sortTokens } from './index-page.js';
import { DEFAULT_ORIGIN, changeCell, formatUsd, renderCite, renderReadAt } from './format.js';
// The calendar the collector freezes by: pure functions, no D1.
import { FREEZE_DEADLINE_MS, FREEZE_WINDOW_END_MS, isoWeeksInYear, lastClosedWeek, weekEndingLabel } from '../../../collector/src/market-week.js';

/** A week, e.g. 2026-w41, or a correction of one, e.g. 2026-w41-c1. */
export const REPORT_KEY_RE = /^\d{4}-w\d{2}(?:-c\d+)?$/;

/** True for a name that can exist: a real ISO week of its year, and a correction number of 1 or more. */
export function isReportKey(key: string): boolean {
  if (!REPORT_KEY_RE.test(key)) return false;
  const year = Number(key.slice(0, 4));
  const week = Number(key.slice(6, 8));
  if (week < 1 || week > isoWeeksInYear(year)) return false;
  const c = key.slice(9);
  return c === '' || Number(c.slice(1)) >= 1;
}

export function notPublishedReason(key: string, firstWeek: string | null, nowIso: string): string {
  const week = key.slice(0, 8);
  const closed = lastClosedWeek(nowIso);
  if (week > closed.week) {
    return "This market week has not closed yet. Its report is published after the week's last session closes at 20:00 ET.";
  }
  if (key !== week) return 'No correction with this name has been published.';
  if (week === closed.week && Date.parse(nowIso) - Date.parse(closed.closeIso) <= FREEZE_WINDOW_END_MS) {
    return `This market week closed on ${weekEndingLabel(closed.closeIso)} at 20:00 ET and its report has not been frozen yet. It is frozen once the ledger has caught up, at the latest ${FREEZE_DEADLINE_MS / 3_600_000} hours after the close.`;
  }
  if (firstWeek === null) return 'No weekly report has been published yet.';
  if (week < firstWeek.slice(0, 8)) return `Weekly reports begin with ${firstWeek}; this week closed before they existed.`;
  return "The collector did not freeze this week inside its freezing window (for example during a ledger gap or downtime), and a late reading is never published as that week's figures.";
}

export function renderReportsList(rows: readonly ReportListRow[]): string {
  const intro = '<h1>Weekly reports</h1>';
  if (rows.length === 0) {
    return renderLayout(
      'pegproof — weekly reports',
      `${intro}<p class="muted">No weekly report has been published yet. Reports are not changed once published; a correction is published as a new report.</p>`,
      { reading: true, current: '/reports' }
    );
  }
  const body = rows
    .map(
      (r) => `<tr><td><a href="/reports/${escapeHtml(r.week)}">${escapeHtml(r.week)}</a></td><td>${escapeHtml(formatUtc(r.frozen_at))}</td><td>${r.ledger_complete === 1 ? 'complete' : 'incomplete'}</td><td>${
        r.supersedes ? `corrects <a href="/reports/${escapeHtml(r.supersedes)}">${escapeHtml(r.supersedes)}</a>` : ''
      }</td></tr>`
    )
    .join('\n');
  return renderLayout(
    'pegproof — weekly reports',
    `${intro}<p class="muted">Frozen once, never edited. A correction is published as a new report that names the one it corrects.</p>
<div class="table-scroll"><table><thead><tr><th>Report</th><th>Frozen</th><th>Ledger</th><th>Note</th></tr></thead><tbody>
${body}
</tbody></table></div>`,
    { reading: true, current: '/reports' }
  );
}

export function renderReportPage(row: ReportRow, corrections: readonly ReportRow[], origin: string = DEFAULT_ORIGIN): string {
  const r = row.report;
  const a = r.aggregates;
  const ending = weekEndingLabel(r.close_time);
  const week = escapeHtml(row.week);
  const correctionNote =
    corrections.length > 0
      ? renderVerdictBox({
          lineText: 'A correction was published',
          band: 'warn',
          bodyHtml: `<p>A correction of this report was published: ${corrections
            .map((c) => `<a href="/reports/${escapeHtml(c.week)}">${escapeHtml(c.week)}</a>`)
            .join(', ')}. This original stays readable below.</p>`,
        })
      : '';
  const correctsNote = row.supersedes
    ? `<p class="muted">This report corrects <a href="/reports/${escapeHtml(row.supersedes)}">${escapeHtml(row.supersedes)}</a>.</p>`
    : '';
  const ledgerNote = r.ledger_complete
    ? ''
    : renderVerdictBox({
        lineText: 'Ledger incomplete when frozen',
        band: 'warn',
        bodyHtml: '<p>The ledger was incomplete for this week when the report was frozen, so its figures are not presented as complete.</p>',
      });
  const frozenNote = renderVerdictBox({
    lineText: 'Frozen report',
    band: 'ok',
    bodyHtml: `<p>Market week ending ${escapeHtml(ending)} (20:00 ET). Frozen ${escapeHtml(formatUtc(row.frozen_at))}; a frozen report is never edited.</p>`,
  });
  const rows = sortTokens(r.tokens)
    .map(
      (t) => `<tr><td><a href="${tokenHref(t.ticker)}">${escapeHtml(t.ticker)}</a></td><td class="num">${renderSharesCell(t, decimalsOf(t))}</td><td class="num">${renderUsdCompact(t.figures)}</td><td class="num">${
        t.total_supply === null ? '<span class="muted">—</span>' : changeCell(t.figures?.change_7d_pct ?? null, t.total_supply === '0')
      }</td></tr>`
    )
    .join('\n');
  const body = `<h1>Weekly report ${week}</h1>
${frozenNote}
${correctionNote}${correctsNote}${ledgerNote}
<p class="lead">${escapeHtml(r.sentence)}</p>
<h2>Total value estimate</h2>
${
  a.priced_tokens > 0
    ? `<p class="figure">≈ ${escapeHtml(formatUsd(a.total_usd))} <span class="muted">Chainlink prices, covering ${a.priced_tokens} of ${r.tokens.length} tokens</span></p>`
    : '<p class="muted">no on-chain price for any token yet</p>'
}
<p>Over the week's 7 days, ${a.grew_7d} grew, ${a.shrank_7d} shrank and ${a.flat_7d} were flat, out of ${a.measured_7d} tokens with enough history.</p>
${renderMovers(a)}
<h2>Tokens</h2>
<div class="table-scroll"><table><thead><tr><th>Ticker</th><th class="num">Shares</th><th class="num">Value est.</th><th class="num">7d change</th></tr></thead><tbody>
${rows}
</tbody></table></div>
${renderReadAt(r.read_at_block, r.read_at_time)}
${renderCite(`pegproof, "Weekly report ${row.week}: market week ending ${ending}", frozen ${formatUtc(row.frozen_at)}, ${origin}/reports/${row.week}, CC-BY-4.0`, `/reports/${row.week}.csv`)}`;
  return renderLayout(`pegproof — weekly report ${row.week}`, body, { asOf: { block: r.read_at_block, time: r.read_at_time }, reading: true, current: '/reports' });
}

export function renderReportNotPublished(key: string, reason: string): string {
  return renderLayout(
    `pegproof — weekly report ${key}`,
    `<h1>Weekly report ${escapeHtml(key)}</h1>
${renderVerdictBox({ lineText: 'Not published.', bodyHtml: `<p>${escapeHtml(reason)}</p>` })}
<p><a href="/reports">All weekly reports</a></p>`,
    { reading: true, current: '/reports' }
  );
}
