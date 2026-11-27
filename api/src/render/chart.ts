/**
 * Server-drawn charts: inline SVG that is the whole chart without JavaScript, so search engines,
 * archives and screenshots see the real figure. A missing value breaks the line and an unresolved
 * ledger gap is hatched: nothing is ever drawn across a stretch the ledger does not cover.
 */
import { escapeHtml } from './layout.js';

/** x in epoch milliseconds */
export interface ChartPoint {
  x: number;
  y: number | null;
}

/** epoch milliseconds */
export interface ChartBand {
  from: number;
  to: number;
}

const W = 720;
const H = 220;
const RIGHT = 12;
const TOP = 12;
const BOTTOM = 28;

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The tick labels are 11 px; a digit or a separator is at most about 0.6 em wide. */
const TICK_CHAR_PX = 6.6;
/** The gap between a label's right end and the plot. */
const TICK_GAP_PX = 6;

/** The left padding that holds the widest y tick label ("$366.20M", "1,291,797") without
 * clipping it at the SVG's left edge, with a small margin, and never below 40. */
export function chartLeftPad(labels: readonly string[]): number {
  const longest = Math.max(0, ...labels.map((l) => l.length));
  return Math.max(40, Math.ceil(longest * TICK_CHAR_PX) + TICK_GAP_PX + 8);
}

export function renderLineChart(opts: {
  id: string;
  title: string;
  points: readonly ChartPoint[];
  bands?: readonly ChartBand[];
  formatY: (v: number) => string;
  note?: string;
  /** "usd" makes the interactive chart label its axis in dollars, like the SVG. */
  unit?: 'usd';
}): string {
  const id = escapeHtml(opts.id);
  const title = escapeHtml(opts.title);
  const note = opts.note ? `<p class="muted chart-note">${escapeHtml(opts.note)}</p>` : '';
  // A non-finite value is a missing value: it never reaches the scale or the path.
  const points = opts.points.map((p) => (p.y !== null && !Number.isFinite(p.y) ? { x: p.x, y: null } : p));
  const ys = points.flatMap((p) => (p.y === null ? [] : [p.y]));
  if (ys.length < 2) {
    return `<figure class="chart" data-chart="${id}"><figcaption>${title}</figcaption><p class="muted">Not enough history to draw this chart yet.</p>${note}</figure>`;
  }
  const xs = points.map((p) => p.x);
  const xMin = Math.min(...xs);
  const xMax = Math.max(...xs);
  let yMin = Math.min(...ys);
  let yMax = Math.max(...ys);
  if (yMin === yMax) {
    const pad = Math.abs(yMin) * 0.01 || 1;
    yMin -= pad;
    yMax += pad;
  }
  const ticks = [0, 1, 2, 3].map((i) => {
    const v = yMin + ((yMax - yMin) * i) / 3;
    return { v, label: opts.formatY(v) };
  });
  const left = chartLeftPad(ticks.map((t) => t.label));
  const sx = (x: number) => left + ((x - xMin) / (xMax - xMin || 1)) * (W - left - RIGHT);
  const sy = (y: number) => TOP + (1 - (y - yMin) / (yMax - yMin)) * (H - TOP - BOTTOM);

  let d = '';
  let pen = false;
  let prevX = 0;
  for (const p of points) {
    if (p.y === null) {
      pen = false;
      continue;
    }
    // The line never joins two points across a ledger gap: the stretch between them is unknown.
    if (pen && (opts.bands ?? []).some((b) => b.from <= prevX && b.to >= p.x)) pen = false;
    d += `${pen ? 'L' : 'M'}${sx(p.x).toFixed(1)} ${sy(p.y).toFixed(1)} `;
    pen = true;
    prevX = p.x;
  }

  const bands = (opts.bands ?? [])
    .filter((b) => b.to >= xMin && b.from <= xMax)
    .map((b) => {
      const x1 = sx(Math.max(b.from, xMin));
      const x2 = sx(Math.min(b.to, xMax));
      return `<rect class="gap" x="${x1.toFixed(1)}" y="${TOP}" width="${Math.max(2, x2 - x1).toFixed(1)}" height="${H - TOP - BOTTOM}" fill="url(#hatch-${id})"><title>ledger gap: not drawn</title></rect>`;
    })
    .join('');
  const grid = ticks
    .map(({ v, label }) => {
      const y = sy(v).toFixed(1);
      return `<line class="grid" x1="${left}" x2="${W - RIGHT}" y1="${y}" y2="${y}"/><text class="tick" x="${left - TICK_GAP_PX}" y="${y}" text-anchor="end" dominant-baseline="middle">${escapeHtml(label)}</text>`;
    })
    .join('');
  const xLabels = `<text class="tick" x="${left}" y="${H - 8}">${isoDay(xMin)}</text><text class="tick" x="${W - RIGHT}" y="${H - 8}" text-anchor="end">${isoDay(xMax)}</text>`;

  return `<figure class="chart" data-chart="${id}"${opts.unit ? ` data-unit="${opts.unit}"` : ''}${bands ? ' data-has-gaps="1"' : ''}><figcaption>${title}</figcaption>
<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="${title}"><defs><pattern id="hatch-${id}" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line class="hatch" x1="0" y1="0" x2="0" y2="6"/></pattern></defs>${grid}${bands}<path class="line" d="${d.trim()}"/>${xLabels}</svg>${note}</figure>`;
}

/** Maps unresolved ledger gaps (block ranges) onto the chart's x axis: from the last point at or
 * before the gap's first block to the first point at or after its last block. */
export function gapBands(points: readonly { x: number; block: number }[], gaps: readonly (readonly [number, number])[]): ChartBand[] {
  if (points.length === 0) return [];
  const sorted = [...points].sort((a, b) => a.block - b.block);
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  return gaps.flatMap(([from, to]) => {
    if (to < first.block || from > last.block) return [];
    const before = [...sorted].reverse().find((p) => p.block <= from) ?? first;
    const after = sorted.find((p) => p.block >= to) ?? last;
    return [{ from: before.x, to: after.x }];
  });
}

export function renderSparkline(values: readonly (number | null)[] | undefined): string {
  const list = values ?? [];
  const ys = list.flatMap((v) => (v === null ? [] : [v]));
  if (ys.length < 2) return '<span class="muted">—</span>';
  const min = Math.min(...ys);
  const max = Math.max(...ys);
  const h = 20;
  // One unit of x per value, stretched to 80 px (preserveAspectRatio none; the stylesheet keeps the
  // stroke's width): a path a third shorter than one in pixels, on a page that draws hundreds.
  let d = '';
  let pen = false;
  list.forEach((v, i) => {
    if (v === null) {
      pen = false;
      return;
    }
    const y = max === min ? h / 2 : h - ((v - min) / (max - min)) * h;
    d += `${pen ? ' ' : 'M'}${i} ${Number(y.toFixed(1))}`;
    pen = true;
  });
  return `<svg class="spark" viewBox="0 0 ${list.length - 1} ${h}" preserveAspectRatio="none" width="80" height="${h}" aria-hidden="true"><path d="${d}"/></svg>`;
}

/** x in epoch seconds, as uPlot's time scale expects */
export interface IslandSeries {
  label: string;
  x: number[];
  y: (number | null)[];
}

export function toIsland(label: string, points: readonly ChartPoint[]): IslandSeries {
  return { label, x: points.map((p) => Math.round(p.x / 1000)), y: points.map((p) => p.y) };
}

/** The chart data the enhancement script reads. `<` is escaped so no value can close the tag. */
export function chartDataIsland(data: Record<string, IslandSeries>): string {
  return `<script type="application/json" id="chart-data">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`;
}
