/**
 * The homepage, laid out as a report: the weekly sentence, headline tiles, the total-value chart,
 * the movers, then every token. Rendered from the public_site_snapshot row plus readHomeExtras;
 * token names come from the registry bundle (D1 has no name column), links use the ticker.
 */
import type { ControlRecordJson, HomeExtras, SiteAggregatesJson, SiteHistoryJson, SiteSnapshot, SiteSnapshotToken, TokenFiguresJson } from '../reads.js';
import { DEGRADED_SNAPSHOT_AGE_MS, NO_HOME_EXTRAS } from '../reads.js';
import { entryForAddress } from '../resolve.js';
import { renderLayout, escapeHtml, formatUtc, tokenHref } from './layout.js';
import { issuerContents } from './issuer-answers.js';
import { blockedSummary } from '../record-of-use.js';
import { chartDataIsland, renderLineChart, renderSparkline, toIsland } from './chart.js';
import { renderTile, renderTiles } from './components.js';
import {
  DEFAULT_ORIGIN,
  changeCell,
  dayToMs,
  formatAge,
  formatAmount,
  formatPct,
  formatUsd,
  renderCite,
  renderReadAtLine,
  sharesRaw,
  displayName,
} from './format.js';
import { marketState, type MarketState } from '../../../collector/src/market-calendar.js';
import { OPERATIONAL, R0_DIVERGENCES } from '../../../collector/src/incident-types.js';
import { FLAT_BAND_PCT, scaled } from '../../../collector/src/site-aggregates.js';
import { REGISTRY } from '../registry.gen.js';
import { otherIssuerNames } from '../issuers.js';

export type RowState =
  | 'complete'
  | 'ledger behind'
  | 'open finding'
  | 'collection problem on our side'
  | 'ledger gap'
  | 'collection stopped'
  | 'not measured yet'
  | 'market closed';

/** One row label, most severe first. Market state never overrides it (see renderMarketIndicator). */
export function deriveRowState(t: SiteSnapshotToken, now: Date): RowState {
  if (t.flags.some((f) => !OPERATIONAL.includes(f))) return 'open finding';
  if (t.flags.length > 0) return 'collection problem on our side';
  if (t.ledger_coverage_24h === 'gap' || t.ledger_coverage_7d === 'gap') return 'ledger gap';
  if (t.state_as_of_time === null) return 'not measured yet';
  if (now.getTime() - Date.parse(t.state_as_of_time) > DEGRADED_SNAPSHOT_AGE_MS) return 'collection stopped';
  if (t.ledger_coverage_24h === 'partial' || t.ledger_coverage_7d === 'partial') return 'ledger behind';
  return 'complete';
}

const capitaliseFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const MARKET_LABEL: Record<Exclude<MarketState, 'open'>, string> = {
  closed: 'market closed',
  holiday: 'holiday, market closed',
};

/** Page-level context for low activity; never changes a row's state. */
function renderMarketIndicator(now: Date): string {
  const state = marketState(now.toISOString());
  if (state === 'open') return '';
  return `<p class="muted">🌙 Reduced on-chain activity is expected (${escapeHtml(MARKET_LABEL[state])}), independent of the collection state.</p>`;
}

export function decimalsOf(t: SiteSnapshotToken): number {
  return entryForAddress(t.address)?.decimals ?? 18;
}

function sharesNumber(t: SiteSnapshotToken): number | null {
  return t.total_supply === null ? null : scaled(sharesRaw(t.total_supply, t.ui_multiplier).toString(), decimalsOf(t));
}

/** Default order: ≈ USD descending; tokens with no USD value after every priced one, by shares
 * descending; ticker breaks ties. */
export function sortTokens(tokens: readonly SiteSnapshotToken[]): SiteSnapshotToken[] {
  return [...tokens].sort((a, b) => {
    // A zero value (no supply) sorts with the unpriced group, by shares.
    const ua = a.figures?.usd ? a.figures.usd : null;
    const ub = b.figures?.usd ? b.figures.usd : null;
    if (ua !== null && ub !== null) return ub - ua || a.ticker.localeCompare(b.ticker);
    if (ua !== null) return -1;
    if (ub !== null) return 1;
    return (sharesNumber(b) ?? -1) - (sharesNumber(a) ?? -1) || a.ticker.localeCompare(b.ticker);
  });
}

export function renderSharesCell(t: SiteSnapshotToken, decimals: number): string {
  if (t.total_supply === null) return '<span class="muted">not measured yet</span>';
  if (t.total_supply === '0') return '<span class="muted">no supply outstanding</span>';
  const shares = escapeHtml(formatAmount(sharesRaw(t.total_supply, t.ui_multiplier), decimals));
  return t.ui_multiplier === null ? `${shares} <span class="muted">(multiplier not observed)</span>` : shares;
}

export function renderUsdCompact(f: TokenFiguresJson | undefined): string {
  if (!f) return '<span class="muted">—</span>';
  if (f.supply === 0) return '<span class="muted">no supply outstanding</span>'; // never "≈ $0.00"
  if (f.price_paused) return '<span class="muted">price paused</span>';
  if (f.price_usd === null) return '<span class="muted">no on-chain price</span>';
  if (f.usd === null) return '<span class="muted">—</span>';
  return `≈ ${escapeHtml(formatUsd(f.usd))}`;
}

export function renderMovers(a: SiteAggregatesJson | undefined): string {
  const head = '<h2>Growing / shrinking (7 days)</h2>';
  if (!a || a.measured_7d === 0) return `${head}<p class="muted">Not enough history yet to compare supply week over week.</p>`;
  const list = (ms: readonly { ticker: string; change_7d_pct: number }[]) =>
    ms.length === 0
      ? '<p class="muted">none</p>'
      : `<ol>${ms.map((m) => `<li><a href="${tokenHref(m.ticker)}">${escapeHtml(m.ticker)}</a> ${escapeHtml(formatPct(m.change_7d_pct))}</li>`).join('')}</ol>`;
  return `${head}<div class="movers"><div><h3>Growing</h3>${list(a.top_growing)}</div><div><h3>Shrinking</h3>${list(a.top_shrinking)}</div></div>`;
}

const MOVER_TOP_N = 5;

/** A token's 7-day move, as the homepage movers use it. `usd` is null without a positive value
 * estimate; `moved` is the estimated dollars minted or burned over the week at today's price,
 * usd − usd / (1 + change / 100), and is null whenever `usd` is. */
interface Move {
  t: SiteSnapshotToken;
  change: number;
  usd: number | null;
  moved: number | null;
}

function zeroSupply(t: SiteSnapshotToken): boolean {
  return t.total_supply === '0' || t.figures?.supply === 0;
}

/** Tokens with a 7-day change. Zero-supply tokens never move (the change is undefined there). */
function movesOf(tokens: readonly SiteSnapshotToken[]): Move[] {
  const out: Move[] = [];
  for (const t of tokens) {
    const change = t.figures?.change_7d_pct ?? null;
    if (change === null || !Number.isFinite(change) || zeroSupply(t)) continue;
    const u = t.figures?.usd ?? null;
    const usd = u !== null && u > 0 ? u : null;
    out.push({ t, change, usd, moved: usd === null ? null : usd - usd / (1 + change / 100) });
  }
  return out;
}

const pctOf = (n: number, total: number) => `${Number(((n / total) * 100).toFixed(1))}%`;

function renderDistribution(moves: readonly Move[], tokens: readonly SiteSnapshotToken[]): string {
  const grew = moves.filter((m) => m.change > FLAT_BAND_PCT).length;
  const shrank = moves.filter((m) => m.change < -FLAT_BAND_PCT).length;
  const flat = moves.length - grew - shrank;
  const zero = tokens.filter(zeroSupply).length;
  const noHistory = tokens.length - moves.length - zero;
  const seg = (cls: string, n: number) => (n > 0 ? `<i class="${cls}" style="width: ${pctOf(n, moves.length)}"></i>` : '');
  const left = [
    noHistory > 0 ? `${noHistory} without 7 days of history` : '',
    zero > 0 ? `${zero} with no supply outstanding` : '',
  ].filter(Boolean);
  return `<div class="dist"><div class="dist-bar" aria-hidden="true">${seg('dist-down', shrank)}${seg('dist-flat', flat)}${seg('dist-up', grew)}</div>
<p class="dist-l"><span class="down"><b>${shrank}</b> shrank in supply</span>, <span class="muted"><b>${flat}</b> flat (within ±${FLAT_BAND_PCT}%)</span>, <span class="up"><b>${grew}</b> grew</span></p>${
    left.length > 0 ? `<p class="dist-x muted">${left.join(', ')}</p>` : ''
  }</div>`;
}

type MoverMode = 'pct' | 'usd';

function signedUsd(v: number): string {
  return v > 0 ? `+${formatUsd(v)}` : formatUsd(v);
}

function renderMoverColumn(list: readonly Move[], mode: MoverMode, side: 'grow' | 'shrink'): string {
  const key = (m: Move) => Math.abs(mode === 'pct' ? m.change : (m.moved as number));
  const max = Math.max(...list.map(key));
  const dir = side === 'grow' ? 'up' : 'down';
  const head = side === 'grow' ? `<span class="up" aria-hidden="true">▲</span> Growing` : `<span class="down" aria-hidden="true">▼</span> Shrinking`;
  const rows = list.map((m, i) => {
    const entry = entryForAddress(m.t.address);
    const width = max > 0 ? Math.max(4, Math.round((key(m) / max) * 100)) : 4;
    const main = mode === 'pct' ? formatPct(m.change) : signedUsd(m.moved as number);
    const sub = mode === 'pct' ? (m.usd === null ? '' : `≈ ${formatUsd(m.usd)}`) : formatPct(m.change);
    return (
      `<a class="mv" href="${tokenHref(m.t.ticker)}"><span class="mv-rk">${i + 1}</span>` +
      `<span class="mv-id"><span class="mv-tk">${escapeHtml(m.t.ticker)}</span><span class="mv-nm">${escapeHtml(entry ? displayName(entry.name) : m.t.ticker)}</span></span>` +
      `<span class="mv-track"><span class="mv-fill mv-fill-${dir}" style="width: ${width}%"></span></span>` +
      `<span class="mv-main ${dir}">${escapeHtml(main)}</span><span class="mv-side">${escapeHtml(sub)}</span></a>`
    );
  });
  return `<div class="mv-col mv-${side}"><h3 class="mv-h">${head}</h3>${rows.length > 0 ? rows.join('') : '<p class="muted">none</p>'}</div>`;
}

function renderMoverLists(variant: string, moves: readonly Move[], mode: MoverMode): string {
  const val = (m: Move) => (mode === 'pct' ? m.change : (m.moved as number));
  const pool = mode === 'usd' ? moves.filter((m) => m.moved !== null) : moves;
  const tie = (a: Move, b: Move) => a.t.ticker.localeCompare(b.t.ticker);
  const grow = pool.filter((m) => m.change > FLAT_BAND_PCT).sort((a, b) => val(b) - val(a) || tie(a, b)).slice(0, MOVER_TOP_N);
  const shrink = pool.filter((m) => m.change < -FLAT_BAND_PCT).sort((a, b) => val(a) - val(b) || tie(a, b)).slice(0, MOVER_TOP_N);
  return `<div class="mv-list mv-${variant}">${renderMoverColumn(grow, mode, 'grow')}${renderMoverColumn(shrink, mode, 'shrink')}</div>`;
}

/** "Who grew, who shrank": the distribution of 7-day changes, then the top movers in three
 * pre-rendered variants (by %, by % among priced tokens, by value moved). Two radios and a
 * checkbox placed before the lists pick the variant with `:checked ~` rules, so the switch works
 * without JavaScript; the default is by %, all tokens. */
export function renderHomeMovers(tokens: readonly SiteSnapshotToken[]): string {
  const head = (controls: string) =>
    `<div class="card-head"><div><p class="label">Last 7 days</p><h2>Who grew, who shrank</h2></div>${controls}</div>`;
  return `<section class="card mv-card" id="movers">${moversInner(tokens, true, head)}</section>`;
}

/** The movers' switches, controls, distribution and lists without their card: on their own card, or
 * as a view of /robinhood's tokens card. `head` places the controls; `tableBelow`: the whole table follows,
 * so the foot links it (on /robinhood's card every token is linked once, under the address check). */
function moversInner(tokens: readonly SiteSnapshotToken[], tableBelow: boolean, head: (controls: string) => string): string {
  const moves = movesOf(tokens);
  if (moves.length === 0) return `${head('')}<p class="muted">Not enough history yet to compare supply week over week.</p>`;
  const controls =
    '<div class="mv-ctrls"><div class="range"><label for="mv-pct" class="seg-btn">By % change</label><label for="mv-usd" class="seg-btn">By value moved</label></div><label for="mv-priced" class="tog">Only tokens with a price</label></div>';
  return `
<input class="sw-in" type="radio" name="mv-mode" id="mv-pct" checked>
<input class="sw-in" type="radio" name="mv-mode" id="mv-usd">
<input class="sw-in" type="checkbox" id="mv-priced">
${head(controls)}
${renderDistribution(moves, tokens)}
${renderMoverLists('pct-all', moves, 'pct')}
${renderMoverLists('pct-priced', moves.filter((m) => m.usd !== null), 'pct')}
${renderMoverLists('usd', moves, 'usd')}
<p class="mv-foot"><span class="mv-note mv-note-pct-all">Largest relative moves; tokens with little supply can swing far.</span><span class="mv-note mv-note-pct-priced">Largest relative moves among priced tokens.</span><span class="mv-note mv-note-usd">Estimated dollars minted or burned over 7 days, priced tokens only.</span> ${tableBelow ? `<a href="#all-tokens">See all ${tokens.length} in the table below</a>` : ''}</p>
`;
}

/** A row's Note: empty when nothing is wrong, otherwise every problem in words. `attn` marks the
 * rows the "Needs attention" chip shows; a token not measured yet is stated but needs no
 * attention. Waiting for the ledger or a check not run yet is not a problem, so it adds nothing. A
 * token still loading its history since launch is stated, muted, and needs no attention either. */
function noteOf(t: SiteSnapshotToken, now: Date): { attn: boolean; text: string } {
  const state = deriveRowState(t, now);
  if (state === 'not measured yet') return { attn: false, text: state };
  const loading = t.history?.loading === true;
  const parts = [state === 'complete' ? '' : state, t.history?.status === 'mismatch' && !loading ? 'does not reconcile' : ''].filter(Boolean);
  if (parts.length > 0) return { attn: true, text: [...parts, loading ? 'history loading' : ''].filter(Boolean).join(', ') };
  return { attn: false, text: loading ? 'history loading' : '' };
}

function noteHtml(note: { attn: boolean; text: string }): string {
  if (note.text === '') return '';
  return `<span class="${note.attn ? 'note-warn' : 'muted'}">${escapeHtml(note.text)}</span>`;
}

/** The 7-day cell: the change itself. */
function renderChangeCell(t: SiteSnapshotToken): string {
  if (t.total_supply === null) return '<span class="muted">—</span>';
  return changeCell(t.figures?.change_7d_pct ?? null, t.total_supply === '0');
}

function moveOf(change: number | null, zero: boolean): 'up' | 'down' | 'flat' | 'none' {
  if (change === null || zero) return 'none';
  return change > FLAT_BAND_PCT ? 'up' : change < -FLAT_BAND_PCT ? 'down' : 'flat';
}

function renderRow(t: SiteSnapshotToken, order: number, extras: HomeExtras, now: Date): string {
  const entry = entryForAddress(t.address);
  const decimals = decimalsOf(t);
  const ticker = escapeHtml(t.ticker);
  const name = escapeHtml(entry ? displayName(entry.name) : t.ticker);
  const note = noteOf(t, now);
  const noteCell = noteHtml(note);
  const usd = t.figures?.usd ?? null;
  const change = t.figures?.change_7d_pct ?? null;
  const search = escapeHtml(`${t.ticker} ${entry?.name ?? ''}`.toLowerCase());
  const shares = renderSharesCell(t, decimals);
  const spark = renderSparkline(extras.siteSeries?.sparklines[t.address.toLowerCase()]);
  // Below 720 px only ticker, shares and the 7-day change stay as columns; the rest is repeated here.
  const more = `<details><summary aria-label="${escapeHtml(`More about ${t.ticker}`)}">⋯</summary><dl class="row-more"><dt>Name</dt><dd>${name}</dd><dt>Value est.</dt><dd>${renderUsdCompact(t.figures)}</dd><dt>30 days</dt><dd>${spark}</dd>${noteCell ? `<dt>Note</dt><dd>${noteCell}</dd>` : ''}</dl></details>`;
  const attrs =
    `data-search="${search}" data-ticker="${ticker}" data-order="${order}" data-shares="${sharesNumber(t) ?? ''}" data-usd="${usd ?? -1}" data-change="${change ?? ''}" ` +
    `data-attn="${note.attn ? 1 : 0}" data-priced="${usd !== null ? 1 : 0}" data-move="${moveOf(change, t.total_supply === '0')}"`;
  return `<tr ${attrs}>
<td><a href="${tokenHref(t.ticker)}">${ticker}</a></td>
<td class="col-name">${name}</td>
<td class="num col-shares">${shares}</td>
<td class="num col-usd">${renderUsdCompact(t.figures)}</td>
<td class="num">${renderChangeCell(t)}</td>
<td class="col-spark">${spark}</td>
<td class="col-note">${noteCell}</td>
<td class="col-more">${more}</td>
</tr>`;
}

/** The full-history note under the tile's figure: what is compared, then the exceptions the
 * figure does not tell apart, then when it was checked. */
function historyLine(h: SiteHistoryJson, now: Date): string {
  return [
    'Everything minted minus everything burned in the ledger equals the supply, for each token.',
    h.mismatch > 0 ? `${h.mismatch} ${h.mismatch === 1 ? 'does' : 'do'} not reconcile.` : '',
    h.ledger_behind > 0 ? `${h.ledger_behind} waiting for the ledger.` : '',
    (h.loading ?? 0) > 0 ? `${h.loading} still loading ${h.loading === 1 ? 'its' : 'their'} history.` : '',
    h.checked_at ? `Checked ${formatAge(h.checked_at, now)}.` : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/** The full-history tile, shared by the homepage and /status: how many tokens reconcile, the
 * exceptions, and when it was checked. */
export function renderHistoryTile(h: SiteHistoryJson | null | undefined, now: Date): string {
  const how = ' <a href="/methodology#full-history-reconciliation">How this is checked</a>';
  if (!h || h.total === 0) {
    return renderTile({ key: 'history', label: 'Full history reconciles', figureHtml: '<span class="muted">—</span>', noteHtml: `The full-history check has not run yet.${how}` });
  }
  return renderTile({
    key: 'history',
    label: 'Full history reconciles',
    figureHtml: `${h.match} / ${h.total}`,
    noteHtml: `${escapeHtml(historyLine(h, now))}${how}`,
    // Amber for a finding; green only when every token reconciles; none while some wait for the ledger.
    band: h.mismatch > 0 ? 'warn' : h.match === h.total ? 'ok' : undefined,
  });
}

function valueFigure(snapshot: SiteSnapshot): { figureHtml: string; noteHtml: string } {
  const a = snapshot.aggregates;
  if (!a) return { figureHtml: '<span class="muted">—</span>', noteHtml: 'Not computed yet.' };
  if (a.priced_tokens === 0) return { figureHtml: '<span class="muted">—</span>', noteHtml: 'no on-chain price for any token yet' }; // never "$0"
  return {
    figureHtml: `≈ ${escapeHtml(formatUsd(a.total_usd))}`,
    noteHtml: `Chainlink prices, covering ${a.priced_tokens} of ${snapshot.tokens.length} tokens`,
  };
}

/** The three headline tiles. A tile that states integrity carries a band: the full-history tile is
 * amber when any token does not reconcile; the incidents tile is amber when an R0 integrity
 * incident is open or the newest measurement is over 2 hours old. Ledger gaps and partial coverage
 * are stated as text; each token page shows its own lines amber. */
function renderHomeTiles(snapshot: SiteSnapshot, now: Date, stale: boolean): string {
  // R0 divergences only, the same set as the token page's first checklist line.
  // Findings are R0 divergences (the same set as the token page's first checklist line); a
  // collection problem is ours, so it is counted apart from them.
  const incidents = snapshot.tokens.filter((t) => t.flags.some((f) => R0_DIVERGENCES.has(f))).length;
  const collecting = snapshot.tokens.filter((t) => t.flags.some((f) => OPERATIONAL.includes(f))).length;
  const collectingNote = collecting > 0 ? `${collecting} ${collecting === 1 ? 'token' : 'tokens'} with a collection problem on our side; ` : '';
  const gaps = snapshot.tokens.filter((t) => t.ledger_coverage_24h === 'gap' || t.ledger_coverage_7d === 'gap').length;
  const partial = snapshot.tokens.filter((t) => t.ledger_coverage_24h === 'partial' || t.ledger_coverage_7d === 'partial').length;
  const ledger = gaps > 0 ? `ledger gap for ${gaps} ${gaps === 1 ? 'token' : 'tokens'}` : partial > 0 ? `ledger partial for ${partial} ${partial === 1 ? 'token' : 'tokens'}` : 'ledger complete';
  const age = stale
    ? `data is ${Math.floor((now.getTime() - Date.parse(snapshot.as_of_time)) / 3_600_000)}h old`
    : `updated ${formatAge(snapshot.as_of_time, now)}`;
  return renderTiles([
    renderHistoryTile(snapshot.history, now),
    renderTile({ key: 'value', label: 'Total value estimate', ...valueFigure(snapshot) }),
    renderTile({
      key: 'incidents',
      label: 'Open findings',
      figureHtml: String(incidents),
      noteHtml: escapeHtml(capitaliseFirst(`${collectingNote}${ledger}, ${age}`)),
      band: stale || incidents > 0 || collecting > 0 ? 'warn' : 'ok',
    }),
  ]);
}

function renderTotalValue(snapshot: SiteSnapshot, extras: HomeExtras): string {
  const a = snapshot.aggregates;
  if (!a) return '<h2>Total value estimate</h2><p class="muted">Not computed yet.</p>';
  const points = (extras.siteSeries?.total_usd ?? []).map(([day, usd]) => ({ x: dayToMs(day), y: usd as number | null }));
  points.push({ x: Date.parse(snapshot.as_of_time), y: a.priced_tokens > 0 ? a.total_usd : null }); // never a live "$0" point
  // The tile above names the source, so the caption only gives the unit.
  const chart = renderLineChart({ id: 'total', title: 'Daily, in US dollars', points, formatY: formatUsd, unit: 'usd' });
  return `<h2>Total value estimate</h2>
${chart}${chartDataIsland({ total: toIsland('Value estimate', points) })}`;
}

/** How a heatmap tile is tinted: the direction of the 7-day change and the tint's strength,
 * |change| / 20% clamped to 1. At half strength or more the tile is "strong" and takes the dark
 * ink; below it, "faint" with the page's strong text colour. `t` places the tile inside its range
 * (theme.ts HEAT), from 0 to 1. Decided here so the text colour never depends on the browser. */
export function heatTone(change: number | null): { dir: 'up' | 'down' | 'none'; strong: boolean; t: number } {
  if (change === null || !Number.isFinite(change) || Math.abs(change) <= FLAT_BAND_PCT) return { dir: 'none', strong: false, t: 0 };
  const a = Math.min(1, Math.abs(change) / 20);
  const strong = a >= 0.5;
  return { dir: change > 0 ? 'up' : 'down', strong, t: strong ? (a - 0.5) / 0.5 : a / 0.5 };
}

const HEAT_MAX_BASIS = 320;
const HEAT_MIN_BASIS = 92;

/** Priced tokens with supply as tiles, largest ≈ USD first; the basis is proportional to ≈ USD. */
function renderHeatmap(sorted: readonly SiteSnapshotToken[]): string {
  const priced = sorted.filter((t) => (t.figures?.usd ?? 0) > 0 && !zeroSupply(t));
  const max = Math.max(0, ...priced.map((t) => t.figures!.usd as number));
  const tiles = priced.map((t) => {
    const f = t.figures!;
    const usd = f.usd as number;
    const tone = heatTone(f.change_7d_pct);
    const basis = Math.max(HEAT_MIN_BASIS, Math.round((usd / max) * HEAT_MAX_BASIS));
    return `<a class="heat-tile heat-${tone.dir} heat-${tone.strong ? 'strong' : 'faint'}" href="${tokenHref(t.ticker)}" style="flex: ${basis} 1 ${basis}px; --t: ${tone.t.toFixed(2)}"><b>${escapeHtml(t.ticker)}</b><span>${escapeHtml(f.change_7d_pct === null ? '—' : formatPct(f.change_7d_pct))}</span><span>≈ ${escapeHtml(formatUsd(usd))}</span></a>`;
  });
  const n = priced.length;
  const note =
    n === 0
      ? 'No token has an on-chain price yet. Every token is in the table view.'
      : `The ${n} ${n === 1 ? 'token' : 'tokens'} with an on-chain price and supply outstanding. The others are only in the table view.`;
  return `<div class="tv-panel tv-heat">${n > 0 ? `<div class="heat">${tiles.join('')}</div>
<p class="heat-legend"><span>Box size: value estimate. Colour: 7-day change in supply</span><span class="heat-grad" aria-hidden="true"></span><span>−20% … +20%</span></p>` : ''}
<p class="muted small">${note}</p></div>`;
}

const SORT_HEADS: readonly { key: string; label: string; cls?: string }[] = [
  { key: 'ticker', label: 'Token' },
  { key: 'shares', label: 'Shares', cls: 'num col-shares' },
  { key: 'usd', label: 'Value est.', cls: 'num col-usd' },
  { key: 'change', label: '7 days', cls: 'num' },
];

/** A sortable header: a button in the cell; the default sort (value estimate, descending) is marked. */
function sortHead(key: string): string {
  const h = SORT_HEADS.find((x) => x.key === key)!;
  const on = key === 'usd';
  const cls = h.cls ? ` class="${h.cls}"` : '';
  return `<th${cls} data-sort="${key}"${on ? ' aria-sort="descending"' : ''}><button type="button" class="sort-btn${on ? ' on' : ''}">${escapeHtml(h.label)} <span class="sort-ind" aria-hidden="true">${on ? '↓' : '↕'}</span></button></th>`;
}

function renderChips(tokens: readonly SiteSnapshotToken[], now: Date): string {
  const moves = tokens.map((t) => moveOf(t.figures?.change_7d_pct ?? null, t.total_supply === '0'));
  const chips: [string, string, number][] = [
    ['all', 'All', tokens.length],
    ['priced', 'With a price', tokens.filter((t) => (t.figures?.usd ?? null) !== null).length],
    ['up', 'Grew', moves.filter((m) => m === 'up').length],
    ['down', 'Shrank', moves.filter((m) => m === 'down').length],
    ['attn', 'Needs attention', tokens.filter((t) => noteOf(t, now).attn).length],
  ];
  return `<div class="chips" id="token-chips" hidden>${chips
    .map(([id, label, n]) => `<button type="button" class="chip" data-chip="${id}" aria-pressed="${id === 'all'}">${label} <b>${n}</b></button>`)
    .join('')}</div>`;
}

/** Every token, in a table or a heatmap. Two radios before both views switch them without
 * JavaScript. Without JavaScript every row renders in the default order; with it, the filter,
 * the chips, the header sort and the "Show all" pager come alive (chart-assets.ts). */
function renderTokensTable(tokens: readonly SiteSnapshotToken[], extras: HomeExtras, now: Date): string {
  const n = tokens.length;
  return `<section class="card all-tokens" id="all-tokens">
<input class="sw-in" type="radio" name="tk-view" id="tv-table" checked>
<input class="sw-in" type="radio" name="tk-view" id="tv-heat">
<div class="card-head"><div><p class="label">${n} tokens on Robinhood Chain</p><h2>All tokens</h2></div><div class="range"><label for="tv-table" class="seg-btn">Table</label><label for="tv-heat" class="seg-btn">Heatmap</label></div></div>
<div class="tv-panel tv-table">
<div class="toolbar"><label class="sr" for="token-filter">Filter tokens</label><input id="token-filter" type="search" placeholder="Filter by ticker or name" hidden>${renderChips(tokens, now)}</div>
${tokensTable(tokens, extras, now, sortHead)}
<p class="tk-foot"><span id="tokens-shown">Showing ${n} of ${n}, sorted by value estimate</span> <span class="tk-act"><button type="button" class="btn" id="tokens-more" hidden>Show all</button> <a href="/tokens.csv">Download CSV</a></span></p>
</div>
${renderHeatmap(tokens)}
</section>`;
}

/** The table's rows, under headers made by `head` (sortable buttons, or plain labels where no script sorts them). */
function tokensTable(tokens: readonly SiteSnapshotToken[], extras: HomeExtras, now: Date, head: (key: string) => string): string {
  return `<div class="table-scroll"><table id="tokens"><thead><tr>
${head('ticker')}<th class="col-name">Name</th>${head('shares')}${head('usd')}${head('change')}<th class="col-spark">30 days</th><th class="col-note">Note</th><th class="col-more"><span class="sr">Details</span></th>
</tr></thead><tbody>
${tokens.map((t, i) => renderRow(t, i, extras, now)).join('\n')}
</tbody></table></div>`;
}

/** How many rows /robinhood's table shows; every token is at /robinhood/tokens. */
export const TOP_TOKENS = 20;

function plainHead(key: string): string {
  const h = SORT_HEADS.find((x) => x.key === key)!;
  return `<th${h.cls ? ` class="${h.cls}"` : ''}>${escapeHtml(h.label)}</th>`;
}

/** /robinhood's tokens card: two views on one card, switched without JavaScript like Table | Heatmap —
 * the largest by value estimate (then a link to every token) and who grew or shrank this week. Two
 * cards one under the other repeated each other: the table has a 7-day column too. */
function renderTokensCard(sorted: readonly SiteSnapshotToken[], tokens: readonly SiteSnapshotToken[], extras: HomeExtras, now: Date): string {
  const total = sorted.length;
  const moversHead = (controls: string) => (controls ? `<div class="card-head">${controls}</div>` : '');
  return `<section class="card mv-card all-tokens" id="all-tokens">
<input class="sw-in" type="radio" name="wk-view" id="wk-largest" checked>
<input class="sw-in" type="radio" name="wk-view" id="wk-movers">
<div class="card-head"><div><p class="label">${total} tokens on Robinhood Chain</p><h2>Largest tokens and the week&#39;s moves</h2></div><div class="range"><label for="wk-largest" class="seg-btn">Largest by value</label><label for="wk-movers" class="seg-btn">Who grew, who shrank</label></div></div>
<div class="wk-panel wk-largest">
${tokensTable(sorted.slice(0, TOP_TOKENS), extras, now, plainHead)}
<p class="tk-foot"><span>The ${TOP_TOKENS} largest of ${total}, by value estimate</span></p>
</div>
<div class="wk-panel wk-movers">${moversInner(tokens, false, moversHead)}</div>
</section>`;
}

/** The page's two full lists, under the address check, as two link cards: every token, and the
 * addresses still blocked (once the record of use is read). The only links to them in the page body. */
function renderFullLists(tokens: number, control: ControlRecordJson | null): string {
  const card = (href: string, title: string, line: string) => `<a class="tok-link" href="${href}"><b>${escapeHtml(title)}</b><span>${line}</span></a>`;
  const all = card('/robinhood/tokens', `All ${tokens} tokens`, 'Value, shares and 7 days for each, with filter, sort and CSV');
  const blocked = control?.blocked.still_blocked.length ? card('/robinhood/blocked', blockedSummary(control), 'Still blocked, each with its transaction') : '';
  return `<div class="tok-links">${all}${blocked}</div>`;
}

/** Nothing to cite until a weekly report exists: this page changes every hour. */
/** The address check: a plain GET form to /search, which sends an address to its /t/ page. */
function renderAddressCheck(): string {
  return `<section class="card" id="check"><div class="card-head"><h2>Check a contract address</h2></div>
<form class="check" action="/search" method="get"><label class="sr" for="check-q">Contract address</label><input id="check-q" name="q" placeholder="0x…" autocomplete="off" spellcheck="false"> <button type="submit">Check</button></form>
<p class="muted small">See whether an address is one of Robinhood&#39;s ${REGISTRY.length} Stock Tokens in the pegproof registry, a known look-alike, or neither. Tokens on Robinhood Chain from ${escapeHtml(otherIssuerNames())} are recognised from each issuer&#39;s own contract list. Apps can ask the same with <a href="/docs#address-lookup">GET /v1/address/{address}</a>, free and without a key.</p></section>`;
}

function renderHomeCite(latestWeek: string | null, origin: string): string {
  if (latestWeek === null) return '';
  const week = escapeHtml(latestWeek);
  return renderCite(
    `pegproof, "Weekly report ${latestWeek}", ${origin}/reports/${latestWeek}, CC-BY-4.0`,
    null,
    `To cite these figures, use the weekly report for <a href="/reports/${week}">${week}</a>.`
  );
}

export function renderIndexPage(
  snapshot: SiteSnapshot,
  now: Date = new Date(),
  extras: HomeExtras = NO_HOME_EXTRAS,
  origin: string = DEFAULT_ORIGIN,
  /** The issuer page's blocks (render/issuer-answers.ts, spec 2026-11-27 pages round): the head with
   * the one h1, the control block and the latest events. Without them the page is its figures alone. */
  parts: { head: string; control: string; events: string } = { head: '', control: '', events: '' }
): string {
  const stale = now.getTime() - Date.parse(snapshot.as_of_time) > DEGRADED_SNAPSHOT_AGE_MS;
  const banner = stale
    ? `<div class="banner">⛔ The index has not advanced in over 2 hours (last update: ${escapeHtml(formatUtc(snapshot.as_of_time))}). The figures shown remain the most recent known, dated below, never hidden.</div>`
    : '';
  const sentence = snapshot.sentence ?? 'Not enough history yet to compare supply week over week.';
  const sorted = sortTokens(snapshot.tokens);
  const cite = renderHomeCite(extras.latestWeek, origin);
  const cut = sorted.length > TOP_TOKENS;
  const body = [
    banner,
    parts.head,
    renderMarketIndicator(now),
    `<p class="lead">${escapeHtml(sentence)}</p>`,
    renderHomeTiles(snapshot, now, stale),
    renderReadAtLine(snapshot.as_of_block, snapshot.as_of_time, now),
    `<section id="its-tokens" aria-labelledby="its-tokens-h"><h2 id="its-tokens-h">Its tokens</h2>
${renderAddressCheck()}
${renderFullLists(sorted.length, snapshot.control ?? null)}
</section>`,
    parts.control,
    `<section class="card" id="total-value">${renderTotalValue(snapshot, extras)}</section>`,
    // More tokens than the table shows: one card with two views; fewer: the movers, then the whole table.
    ...(cut ? [renderTokensCard(sorted, snapshot.tokens, extras, now)] : [renderHomeMovers(snapshot.tokens), renderTokensTable(sorted, extras, now)]),
    parts.events,
    cite ? `<div id="cite">${cite}</div>` : '',
  ]
    .filter(Boolean)
    .join('\n');
  return renderLayout('pegproof — tokenized stock supply on Robinhood Chain', body, {
    asOf: { block: snapshot.as_of_block, time: snapshot.as_of_time },
    charts: true,
    tableTools: !cut,
    contents: issuerContents(body),
    phoneContents: false,
    current: '/robinhood',
  });
}

/** /robinhood/tokens: every token's row, filter, sort and heatmap, the table /robinhood cuts to its largest. */
export function renderTokensPage(snapshot: SiteSnapshot, now: Date, extras: HomeExtras): string {
  const sorted = sortTokens(snapshot.tokens);
  const body = `<h1>Robinhood&#39;s tokens</h1>
<p class="lead">Every Stock Token on Robinhood Chain with its shares, value estimate and last 7 days. Who controls them and what happened is on <a href="/robinhood">Robinhood&#39;s page</a>.</p>
${renderReadAtLine(snapshot.as_of_block, snapshot.as_of_time, now)}
${renderTokensTable(sorted, extras, now)}`;
  return renderLayout('pegproof — Robinhood’s tokens', body, {
    asOf: { block: snapshot.as_of_block, time: snapshot.as_of_time },
    tableTools: true,
    current: '/robinhood/tokens',
  });
}
