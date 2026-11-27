/**
 * `/status`: how the collector has run, from its own records (public_status_daily, written by
 * collector/src/status-daily.ts), next to the homepage's full-history counts and the state of the
 * daily token list check. No D1 here; the route's reads (index.ts) cost 2 statements. Complete
 * without JavaScript: tiles and one table.
 */
import type { SiteHistoryJson, StatusData, StatusDayRow } from '../reads.js';
import { STATUS_DAYS } from '../reads.js';
import { escapeHtml, formatUtc, renderLayout } from './layout.js';
import { renderTile, renderTiles } from './components.js';
import { renderHistoryTile } from './index-page.js';

const DAY_MS = 86_400_000;

const count = (n: number) => n.toLocaleString('en-US');
const plural = (n: number, one: string, many: string) => `${count(n)} ${n === 1 ? one : many}`;

/** ok / total as a percentage to one decimal, rounded down, so a share below 100% never reads as
 * 100.0%. Null without ticks. */
export function okShare(ok: number, total: number): string | null {
  if (!(total > 0)) return null;
  return `${(Math.floor((ok * 1000) / total) / 10).toFixed(1)}%`;
}

function dayOffset(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** The table's days, newest first: today back STATUS_DAYS days, never before the first recorded
 * day. A day with no row is a day with no recorded tick. */
function windowDays(status: StatusData, today: string): { day: string; row: StatusDayRow | null }[] {
  const byDay = new Map(status.days.map((d) => [d.day, d]));
  const out: { day: string; row: StatusDayRow | null }[] = [];
  const newest = status.days[0]?.day && status.days[0].day > today ? status.days[0].day : today;
  for (let i = 0; i < STATUS_DAYS; i++) {
    const day = dayOffset(newest, -i);
    if (status.firstDay === null || day < status.firstDay) break;
    out.push({ day, row: byDay.get(day) ?? null });
  }
  return out;
}

function shareTile(key: string, label: string, ok: number, total: number, incomplete: number, empty: string): string {
  const completed = total - incomplete;
  const share = okShare(completed, total);
  if (share === null) return renderTile({ key, label, figureHtml: '<span class="muted">—</span>', noteHtml: escapeHtml(empty) });
  return renderTile({
    key,
    label,
    figureHtml: escapeHtml(share),
    noteHtml: escapeHtml(`${count(completed)} of ${plural(total, 'tick', 'ticks')} finished. ${count(ok)} had every step succeed.`),
  });
}

function listCheckTile(status: StatusData | null): string {
  const label = 'Robinhood token list check';
  const c = status?.listCheck ?? null;
  if (c === null) {
    return renderTile({ key: 'list-check', label, figureHtml: '<span class="muted">—</span>', noteHtml: 'Not run yet. Once a day the registry is compared with the token list Robinhood publishes.' });
  }
  const open = [
    c.unlisted > 0 ? `${plural(c.unlisted, 'token', 'tokens')} on Robinhood's list ${c.unlisted === 1 ? 'is' : 'are'} not in the registry yet` : '',
    c.other_findings > 0 ? `${plural(c.other_findings, 'other difference', 'other differences')} with the list ${c.other_findings === 1 ? 'is' : 'are'} under review` : '',
  ].filter(Boolean);
  const note =
    c.consecutive_failures === 0
      ? `Succeeded${open.length ? `: ${open.join('; ')}` : ''}. Once a day the registry is compared with the token list Robinhood publishes.`
      : `Failed ${plural(c.consecutive_failures, 'day', 'days')} in a row. ${c.last_ok_at ? `Last success ${formatUtc(c.last_ok_at)}.` : 'No success recorded yet.'}`;
  return renderTile({ key: 'list-check', label, figureHtml: escapeHtml(c.last_check_day), noteHtml: escapeHtml(note) });
}

function dayRow(day: string, row: StatusDayRow | null, today: string): string {
  const date = `${escapeHtml(day)}${day === today ? ' (so far)' : ''}`;
  if (row === null || row.ticks_total === 0) {
    const opened = row?.incidents_opened ?? 0;
    const resolved = row?.incidents_resolved ?? 0;
    return `<tr><td>${date}</td><td><span class="muted">no ticks recorded</span></td><td>0</td><td>0</td><td>${count(opened)}</td><td>${count(resolved)}</td></tr>`;
  }
  return `<tr><td>${date}</td><td>${count(row.ticks_total)}</td><td>${count(row.ticks_incomplete)}</td><td>${count(row.ticks_ok)}</td><td>${count(row.incidents_opened)}</td><td>${count(row.incidents_resolved)}</td></tr>`;
}

const EXPLAINER = `<p class="muted small">Every 10 minutes the collector pins a recent block of Robinhood Chain, takes the snapshots that are due, adds new events to the ledger and refreshes the published figures. Each run is one tick. A tick that could not finish stopped early, for example when the chain head could not be read. A tick that finished had every step succeed unless its ledger step was refused by the chain node or skipped because the ledger was far behind; later ticks catch up.</p>
<p class="muted small">Integrity incidents are differences between the ledger and a fresh chain read (R0) and ledger rebaselines, counted on the day they were opened; the resolved count for a day can rise later. Collection errors on our side are not counted here. See <a href="/methodology#detectors">the detectors</a> and <a href="/methodology#closing-incidents">how incidents are closed</a>.</p>`;

export function renderStatusPage(status: StatusData | null, history: SiteHistoryJson | null, now: Date): string {
  const today = now.toISOString().slice(0, 10);
  const intro = '<h1>Status</h1>\n<p>How the pegproof collector has run, counted from its own record of every tick.</p>';
  const recorded = status !== null && status.firstDay !== null;

  let since: string;
  let notice = '';
  if (status === null) {
    notice = '<p class="muted">Status data is not available yet.</p>';
    since = renderTile({ key: 'since', label: 'Recording since', figureHtml: '<span class="muted">—</span>', noteHtml: 'Not available yet.' });
  } else if (!recorded) {
    notice = '<p class="muted">No ticks have been recorded yet.</p>';
    since = renderTile({ key: 'since', label: 'Recording since', figureHtml: '<span class="muted">—</span>', noteHtml: 'No ticks recorded yet.' });
  } else {
    since = renderTile({
      key: 'since',
      label: 'Recording since',
      figureHtml: escapeHtml(status.firstDay!),
      noteHtml: escapeHtml(`${plural(status.recordedDays, 'day', 'days')} recorded. The first day with a recorded tick; nothing earlier is known.`),
    });
  }

  const window = recorded ? windowDays(status!, today) : [];
  const recent = window.map((w) => w.row).filter((r): r is StatusDayRow => r !== null);
  const sum = (k: 'ticks_total' | 'ticks_ok' | 'ticks_incomplete') => recent.reduce((a, r) => a + r[k], 0);

  const tiles = renderTiles([
    since,
    shareTile('ticks-30d', `Ticks completed, last ${STATUS_DAYS} days`, sum('ticks_ok'), sum('ticks_total'), sum('ticks_incomplete'), `No ticks recorded in the last ${STATUS_DAYS} days.`),
    shareTile('ticks-all', 'Ticks completed, all recorded days', status?.allOk ?? 0, status?.allTotal ?? 0, status?.allIncomplete ?? 0, 'No ticks recorded yet.'),
    renderHistoryTile(history, now),
    listCheckTile(status),
  ]);

  const newest = status?.days[0];
  const last = newest && newest.updated_at ? `<p class="muted">Last tick recorded ${escapeHtml(formatUtc(newest.updated_at))}.</p>` : '';

  const table = recorded
    ? `<h2>Last ${STATUS_DAYS} days</h2>
<div class="table-scroll"><table><thead><tr><th>Day (UTC)</th><th>Ticks</th><th>Could not finish</th><th>Every step succeeded</th><th>Integrity incidents opened</th><th>Of those, resolved</th></tr></thead><tbody>
${window.map((w) => dayRow(w.day, w.row, today)).join('\n')}
</tbody></table></div>`
    : '';

  return renderLayout('pegproof — status', [intro, notice, tiles, last, table, EXPLAINER].filter(Boolean).join('\n'), {});
}
