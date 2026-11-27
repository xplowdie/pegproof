/**
 * The per-token page `/t/{ticker}`, built so a reader can check its claims rather than trust them,
 * and the page for an address that is a known look-alike. Complete without JavaScript: the tabs
 * are CSS-only radios and the copy buttons stay hidden. No D1 here; the route's reads (index.ts)
 * cost 3 statements, ≤110 rows.
 */
import type { EventRow, SiteSnapshotToken, TokenPageSummaryRow, TokenSeriesJson, TokenSummaryRow } from '../reads.js';
import { DEGRADED_SNAPSHOT_AGE_MS } from '../reads.js';
import { REGISTRY, type ImpostorEntry, type OtherIssuerLookAlike, type OtherIssuerToken, type RegistryEntry } from '../registry.gen.js';
import { escapeHtml, formatUtc, renderLayout, tokenHref } from './layout.js';
import { renderGlyph, renderProofStamp, type Status } from './status.js';
import { OPERATIONAL, R0_DIVERGENCES } from '../../../collector/src/incident-types.js';
import { chartDataIsland, gapBands, renderLineChart, toIsland } from './chart.js';
import { renderTile, renderTiles, renderVerdictBox } from './components.js';
import {
  DEFAULT_ORIGIN,
  changeCell,
  dayToMs,
  formatAge,
  formatAmount,
  formatBlockCount,
  formatCompact,
  formatUnits,
  formatUsd,
  plainUnits,
  renderReadAt,
  sharesRaw,
  truncateAddress,
  usdParts,
  displayName,
} from './format.js';
import { DEFAULT_RPC, SELECTORS, blockHex } from './verify-script.js';
import { scaled, tokenFigures, type TokenFigures } from '../../../collector/src/site-aggregates.js';
import { feedForToken, type PriceFeed } from '../../../collector/src/price-feeds.js';
import { multipliersAgree } from '../../../registry/src/robinhood-assets.js';
import type { LookupAnswer } from '../lookup.js';
import { stockOfToken } from '../stocks.js';

// Robinhood Chain's explorer as its docs name it (docs.robinhood.com/chain/connecting).
const EXPLORER_BASE = 'https://robinhoodchain.blockscout.com';

function explorerAddressUrl(address: string): string {
  return `${EXPLORER_BASE}/address/${address}`;
}
function explorerTxUrl(txHash: string): string {
  return `${EXPLORER_BASE}/tx/${txHash}`;
}

/** A link to the explorer's address page; `cls` styles it (the events table shows chips). */
function renderAddressLink(address: string, cls?: string): string {
  const truncated = escapeHtml(truncateAddress(address));
  const full = escapeHtml(address);
  return `<a${cls ? ` class="${cls}"` : ''} href="${escapeHtml(explorerAddressUrl(address))}" title="${full}"><code>${truncated}</code></a>`;
}

/** A link to the explorer's transaction page. */
function renderTxLink(txHash: string): string {
  const truncated = escapeHtml(truncateAddress(txHash));
  const full = escapeHtml(txHash);
  return `<a class="mono" href="${escapeHtml(explorerTxUrl(txHash))}" title="${full}">${truncated}</a>`;
}

/** A copy button for `value`. Hidden until the layout's script finds a clipboard: without
 * JavaScript it could do nothing, and the value next to it stays selectable text. */
function copyButton(value: string, label: string, cls = 'copy-btn chip', text = 'Copy'): string {
  return `<button class="${cls}" type="button" data-copy="${escapeHtml(value)}" aria-label="${escapeHtml(label)}" hidden>${escapeHtml(text)}</button>`;
}

/** The only words the pages use for `events.kind`. Transfers are left out of the table (see
 * shownEvents); an unknown kind is "other" in a neutral pill ("unexplained" is the detectors' word
 * for a flagged event). */
export const KIND_LABEL: Record<string, { word: string; pill: string }> = {
  mint: { word: 'minted', pill: 'pill-mint' },
  issue: { word: 'issued', pill: 'pill-in' },
  burn: { word: 'burned', pill: 'pill-burn' },
  redeem: { word: 'redeemed', pill: 'pill-out' },
};
function renderKind(kind: string): string {
  const k = KIND_LABEL[kind] ?? { word: 'other', pill: 'pill-other' };
  return `<span class="pill ${k.pill}">${escapeHtml(k.word)}</span>`;
}

/** A TokenSummaryRow with its flags parsed. */
function asSiteSnapshotToken(summary: TokenSummaryRow): SiteSnapshotToken {
  return { ...summary, flags: JSON.parse(summary.flags) as string[] };
}

/** Exact shares with the multiplier and the formula beside them; without an observed multiplier,
 * the token supply itself, saying so. */
function exactShares(totalSupply: string, uiMultiplier: string | null, decimals: number): string {
  if (uiMultiplier === null) return `${formatUnits(totalSupply, decimals)} <span class="muted">(multiplier not observed)</span>`;
  return (
    `${formatUnits(sharesRaw(totalSupply, uiMultiplier).toString(), decimals)} ` +
    `<span class="muted">(× ${formatUnits(uiMultiplier, 18)}; shares outstanding = totalSupply × uiMultiplier / 1e18)</span>`
  );
}

/** A signed net amount in shares (raw token units × the current multiplier): a rise in --ok, a
 * fall in --down, zero uncoloured. */
function signedShares(raw: string, uiMultiplier: string | null, decimals: number): string {
  const v = sharesRaw(raw, uiMultiplier);
  const text = escapeHtml(formatAmount(v, decimals));
  if (v > 0n) return `<span class="up">+${text}</span>`;
  if (v < 0n) return `<span class="down">${text}</span>`;
  return text;
}

/** A USD price per token, two decimals, grouped. */
function formatPrice(v: number): string {
  return `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}


/** The token's head. On a stock's page (`monitored`) the stock is already the title, so this opens
 * the monitored section with an h2; on its own it carries the page's h1. Both give the full address
 * (selectable; the copy button needs JavaScript), where the token is listed, how many other
 * contracts use its ticker, and the explorer and CSV links. The look-alike line sits here, not in
 * the checklist: it is about other contracts, not a check of this token. */
function renderHero(entry: RegistryEntry, lookAlikes: number, monitored: boolean): string {
  const ticker = escapeHtml(entry.ticker);
  const full = escapeHtml(entry.address);
  const enc = encodeURIComponent(entry.ticker);
  const title = monitored
    ? `<h2 id="monitored-h">Robinhood ${ticker}, monitored by pegproof</h2>`
    : [
        `<p class="label">${escapeHtml(displayName(entry.name))}${displayName(entry.name) === entry.name ? '' : ' <span class="pill pill-rh">Robinhood Token</span>'}</p>`,
        `<h1 class="ticker">${ticker}</h1>`,
      ].join('\n');
  return [
    `<div class="token-head"${monitored ? '' : ' id="overview"'}>`,
    '<div class="hero-id">',
    title,
    `<p class="addr"><code class="addr-full">${full}</code> ${copyButton(entry.address, 'Copy contract address')}</p>`,
    `<p class="genuine">Robinhood&#39;s ${ticker} token, as listed in the <a href="/methodology#registry-and-look-alikes">pegproof registry</a></p>`,
    lookAlikes > 0
      ? `<p class="lk-line">${lookAlikes} other contract${lookAlikes === 1 ? ' uses' : 's use'} the ${ticker} ticker. <a href="#look-alikes">Compare addresses</a></p>`
      : '',
    '</div>',
    `<nav class="hero-actions" aria-label="${ticker} links"><a class="btn" href="${escapeHtml(explorerAddressUrl(entry.address))}">Explorer</a><a class="btn" href="/t/${escapeHtml(enc)}/series.csv">CSV</a></nav>`,
    '</div>',
  ].join('\n');
}

/** "On this page" for a token page: with a stock top its two sections come first. */
function tokenContents(entry: RegistryEntry, lookAlikes: number, monitored: boolean): { id: string; label: string }[] {
  const head = monitored
    ? [
        { id: 'control', label: 'Who controls each version' },
        { id: 'copycats', label: 'Copycats' },
        { id: 'monitored', label: `Robinhood ${entry.ticker}` },
      ]
    : [
        { id: 'overview', label: 'Overview' },
        { id: 'supply-chart', label: 'Supply chart' },
      ];
  return [
    ...head,
    { id: 'activity', label: 'Activity' },
    ...(lookAlikes > 0 ? [{ id: 'look-alikes', label: 'Look-alikes' }] : []),
    { id: 'verify', label: 'Verify it yourself' },
    { id: 'cite', label: 'Cite' },
  ];
}

const RELATION: Record<Status, string> = { adds: 'equals', differs: 'does not equal', open: 'is not yet explained against', unchecked: 'is not yet compared with' };

/** Supply on-chain = minted minus burned since launch: the full-history check as the section's
 * signature. The check compares at its own block, which can be older than the supply shown above,
 * so figures appear on both sides only when it compared at the same block; otherwise the proof
 * stamp names the block it compared at. */
function renderSupplyEquation(entry: RegistryEntry, summary: TokenPageSummaryRow, now: Date): string {
  const status: Status = summary.history_status === 'match' ? 'adds' : summary.history_status === 'mismatch' ? 'differs' : 'unchecked';
  const same =
    summary.history_snap_block !== null && summary.history_snap_block === summary.state_as_of_block && summary.history_diff !== null && summary.total_supply !== null;
  const left = same ? formatAmount(summary.total_supply!, entry.decimals, 4) : null;
  const right = same ? formatAmount(BigInt(summary.total_supply!) + BigInt(summary.history_diff!), entry.decimals, 4) : null;
  const term = (label: string, fig: string | null) =>
    `<span class="eq-term">${fig === null ? '' : `<span class="eq-num">${escapeHtml(fig)}</span>`}<span class="eq-cap">${escapeHtml(label)}</span></span>`;
  const note =
    status === 'differs'
      ? `<p class="eq-note">Difference ${historyDifference(summary.history_diff, entry, escapeHtml(entry.ticker))}</p>`
      : status === 'unchecked'
        ? `<p class="eq-note">${summary.history_status === 'ledger-behind' ? 'Waiting for the ledger to reach the block it compares at' : 'The full-history check has not run for this token yet'}</p>`
        : '';
  const stamp = summary.history_snap_block === null ? '' : renderProofStamp(summary.history_snap_block, summary.history_checked_at, now, 'compared at');
  return `<div class="sup-eq">${term('Supply on-chain', left)}${renderGlyph(status, 44)}<span class="sr">${RELATION[status]}</span>${term('Minted minus burned since launch', right)}</div>
${note}${stamp}`;
}

/** One checklist row: `state` decides its dot and colour, and the verdict counts the `warn` rows.
 * An `info` row states a fact without judging it and is never counted. `title` and `note` are
 * HTML the caller has escaped; the note states only facts this page holds (blocks, ages, coverage,
 * a stored list value), never more. */
interface CheckItem {
  /** `pending`: the check has not run or waits for the ledger; drawn dashed, never counted. */
  state: 'ok' | 'warn' | 'info' | 'pending';
  title: string;
  note: string;
}

function checkItem(ok: boolean, title: string, note = ''): CheckItem {
  return { state: ok ? 'ok' : 'warn', title, note };
}

/** An info row shows two values that differ without judging them, so it reads as `≠` but is not
 * counted. */
const CHECK_STATUS: Record<CheckItem['state'], Status> = { ok: 'adds', warn: 'differs', info: 'differs', pending: 'unchecked' };

function renderCheckItem(item: CheckItem): string {
  const note = item.note ? `<span class="check-s">${item.note}</span>` : '';
  const status = CHECK_STATUS[item.state];
  return `<li class="check st-${status}">${renderGlyph(status)}<span class="check-body"><span class="check-t">${item.title}</span>${note}</span></li>`;
}

/** The on-chain uiMultiplier against the value Robinhood publishes in its token list (stored by
 * the collector's daily list check), compared with the same tolerance the check alerts on. A
 * difference is stated, not judged: the list can trail or lead the contract around a corporate
 * action. Null (no row) without both values. */
function multiplierItem(summary: TokenPageSummaryRow): CheckItem | null {
  const onChain = summary.ui_multiplier;
  const listed = summary.rh_multiplier ?? null;
  const day = summary.rh_checked_day ?? null;
  if (onChain === null || listed === null || day === null) return null;
  if (!/^[0-9]+$/.test(onChain) || /^0+$/.test(onChain) || !/^[0-9]+$/.test(listed)) return null;
  const pending = summary.rh_pending_multiplier;
  const pendingNote =
    pending && /^[0-9]+$/.test(pending) ? ` Robinhood also lists a pending multiplier of ${escapeHtml(formatUnits(pending, 18))}.` : '';
  const checked = `checked ${escapeHtml(day)}`;
  if (multipliersAgree(listed, onChain)) {
    return checkItem(true, 'Multiplier matches Robinhood&#39;s published value', `${escapeHtml(formatAmount(onChain, 18, 6))} on-chain and in Robinhood&#39;s token list, ${checked}${pendingNote ? `.${pendingNote}` : ''}`);
  }
  return {
    state: 'info',
    title: 'Multiplier differs from Robinhood&#39;s published value',
    note: `On-chain ${escapeHtml(formatUnits(onChain, 18))}, Robinhood&#39;s token list ${escapeHtml(formatUnits(listed, 18))}, ${checked}.${pendingNote} Not counted as a finding: the list and the contract can be out of step for a while around a corporate action. See <a href="/methodology#multiplier-from-a-second-source">how the two are compared</a>`,
  };
}

const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function ledgerItem(summary: TokenPageSummaryRow, t: SiteSnapshotToken, now: Date): CheckItem {
  const checked = `checked ${escapeHtml(formatAge(summary.updated_at, now))}`;
  const stale = summary.state_as_of_time === null || now.getTime() - Date.parse(summary.state_as_of_time) > DEGRADED_SNAPSHOT_AGE_MS;
  const gap = t.ledger_coverage_24h === 'gap' || t.ledger_coverage_7d === 'gap';
  const partial = t.ledger_coverage_24h === 'partial' || t.ledger_coverage_7d === 'partial';
  // Coverage is stated for the 24-hour and 7-day windows, so "no gaps" is claimed for 7 days only.
  if (!gap && !partial && !stale) return checkItem(true, 'Ledger complete', `No gaps in the last 7 days, ${checked}`);
  const why = gap
    ? 'the ledger has an unresolved gap'
    : partial
      ? 'the ledger is behind the chain'
      : summary.state_as_of_time === null
        ? 'not measured yet'
        : `the newest measurement is from ${escapeHtml(formatAge(summary.state_as_of_time, now))}`;
  const state = !gap && !partial && summary.state_as_of_time === null ? 'pending' : 'warn';
  return { state, title: 'Ledger not complete', note: `${capitalise(why)}, ${checked}` };
}

/** A token whose history backfill has not finished and whose proof does not match yet: until its
 * history since launch is in, a gap is the history not loaded, not a finding. */
function historyLoading(summary: TokenPageSummaryRow): boolean {
  const s = summary.backfill_state;
  return (s === 'queued' || s === 'loaded' || s === 'verifying') && summary.history_status !== 'match';
}

function historyItem(entry: RegistryEntry, summary: TokenPageSummaryRow, now: Date): CheckItem {
  const ticker = escapeHtml(entry.ticker);
  const checked = summary.history_checked_at === null ? null : `checked ${escapeHtml(formatAge(summary.history_checked_at, now))}`;
  // The proof compares at the newest snapshot the ledger has reached, which can be older than the
  // supply shown at the top of the page, so the block it compared at is named.
  const supplyAt = summary.history_snap_block === null ? 'the measured supply' : `the supply at block ${formatBlockCount(summary.history_snap_block)}`;
  if (historyLoading(summary)) {
    // Drawn dashed like a check not run yet, never as a difference, and not counted.
    return {
      state: 'pending',
      title: 'Full history is still loading',
      note: `${ticker} was added recently and its mint and burn history since launch is being loaded, so it is not compared yet. See <a href="/methodology#full-history-reconciliation">how this is checked</a>`,
    };
  }
  switch (summary.history_status) {
    case 'match':
      return checkItem(true, 'Full history reconciles', `Everything minted minus everything burned in the ledger equals ${supplyAt}${checked ? `, ${checked}` : ''}`);
    case 'mismatch':
      return checkItem(
        false,
        'Full history does not reconcile',
        `Difference ${historyDifference(summary.history_diff, entry, ticker)}: everything minted minus everything burned in the ledger, minus ${supplyAt}${checked ? `; ${checked}` : ''}. See <a href="/methodology#full-history-reconciliation">how this is checked</a>`
      );
    case 'ledger-behind':
      return {
        state: 'pending',
        title: 'Full-history check is waiting for the ledger',
        note: summary.history_snap_block === null ? '' : `It compares once the ledger reaches block ${formatBlockCount(summary.history_snap_block)}`,
      };
    default:
      return { state: 'pending', title: 'Full-history check has not run for this token yet', note: '' };
  }
}

/** The difference in whole token units. A difference smaller than the 6 digits shown would print
 * as 0, so it falls back to the exact figure; a missing difference prints as a dash. */
function historyDifference(diff: string | null, entry: RegistryEntry, ticker: string): string {
  if (diff === null) return '—';
  const raw = BigInt(diff);
  let text = formatAmount(raw, entry.decimals, 6);
  if (raw !== 0n && /^[−-]?0$/.test(text)) text = plainUnits(raw, entry.decimals);
  return `${escapeHtml(text)} ${ticker}`;
}

/** "All checks pass", how many of the four checks need attention, or, with none, how many have
 * not run yet. */
export function verdictLine(findings: number, pending = 0): string {
  if (findings === 0 && pending > 0) return `No differences; ${pending} ${pending === 1 ? 'check has' : 'checks have'} not run yet`;
  if (findings === 0) return 'All checks pass';
  return `${findings} ${findings === 1 ? 'finding needs' : 'findings need'} attention`;
}

/** The verdict box: one line, when the figures were read, and the checklist of the four checks of
 * this token's own figures, which the verdict counts. Then, outside the box, the multiplier against
 * Robinhood's published value when both are known: never counted, so a "≠" there never sits under
 * the verdict's "All checks pass". */
function renderVerdict(entry: RegistryEntry, summary: TokenPageSummaryRow, t: SiteSnapshotToken, now: Date): string {
  const r0 = t.flags.filter((f) => R0_DIVERGENCES.has(f));
  const collecting = t.flags.filter((f) => OPERATIONAL.includes(f));
  const other = t.flags.filter((f) => !R0_DIVERGENCES.has(f) && !OPERATIONAL.includes(f));
  const flagsLink = 'See <a href="/methodology#flags">what each flag means</a>';
  const checks = [
    r0.length === 0
      ? checkItem(true, 'Event ledger agrees with a fresh chain read', 'No difference is open between the ledger and the chain read again for this token')
      : checkItem(
          false,
          `${r0.length} open integrity finding${r0.length === 1 ? '' : 's'}`,
          `${r0.map(escapeHtml).join(', ')}. See <a href="/methodology#closing-incidents">how findings are closed</a>`
        ),
    other.length > 0
      ? checkItem(false, `Open flag: ${other.map(escapeHtml).join(', ')}`, `Under review. ${flagsLink}`)
      : collecting.length > 0
        ? checkItem(false, 'Collection problem on our side', `The latest read of this token failed, so its figures may be late. This clears at the next successful read. ${flagsLink}`)
        : checkItem(true, 'No open flags', 'Nothing about this token is under review or failing to collect'),
    ledgerItem(summary, t, now),
    historyItem(entry, summary, now),
  ];
  const multiplier = multiplierItem(summary);
  const findings = checks.filter((c) => c.state === 'warn').length;
  const pending = checks.filter((c) => c.state === 'pending').length;
  const readAt =
    summary.state_as_of_block === null || summary.state_as_of_time === null
      ? 'Not measured yet'
      : `Read at block ${formatBlockCount(summary.state_as_of_block)}, ${escapeHtml(formatAge(summary.state_as_of_time, now))}`;
  return renderVerdictBox({
    lineText: verdictLine(findings, pending),
    band: findings > 0 ? 'st-differs' : pending > 0 ? 'st-unchecked' : 'st-adds',
    label: 'Checklist',
    bodyHtml: `<p class="verdict-sub">${readAt}</p><ul class="checklist">${checks.map(renderCheckItem).join('')}</ul>`,
  }) + (multiplier ? renderListComparison(multiplier) : '');
}

function renderListComparison(item: CheckItem): string {
  const label = 'Compared with Robinhood&#39;s token list';
  return `<section class="list-compare" aria-label="${label}"><p class="list-compare-h">${label}</p><ul class="checklist">${renderCheckItem(item)}</ul></section>`;
}

/** The four headline tiles. Shares are shown to 2 decimals, rounded toward zero as in every table;
 * the exact figure and its multiplier formula are under "Verify it yourself". */
function renderTokenTiles(entry: RegistryEntry, summary: TokenPageSummaryRow, figures: TokenFigures): string {
  const total = summary.total_supply;
  let shares: string;
  let sharesNote = '';
  if (summary.state_as_of_block === null || total === null) {
    shares = '<span class="muted">not measured yet</span>';
  } else if (total === '0') {
    shares = '<span class="muted">no supply outstanding</span>';
  } else {
    shares = escapeHtml(formatAmount(sharesRaw(total, summary.ui_multiplier), entry.decimals));
    const change = figures.change_7d_pct === null ? 'not enough history for a 7-day change' : `${changeCell(figures.change_7d_pct, false)} over 7 days`;
    sharesNote = `${capitalise(`${summary.ui_multiplier === null ? 'token supply (multiplier not observed), ' : ''}${change}`)}. <a href="#verify">Exact figure</a>`;
  }
  const usd = usdParts(figures);
  // The price per token leads the note when there is a value to explain; the paused and missing
  // wordings stay as usdParts states them.
  const valueNote =
    figures.usd !== null && figures.price_usd !== null && total !== '0'
      ? `${escapeHtml(formatPrice(figures.price_usd))} per token from Chainlink${figures.price_updated_at === null ? '' : `, as of ${escapeHtml(formatUtc(figures.price_updated_at * 1000))}`}`
      : usd.note;
  const net = (raw: string) => signedShares(raw, summary.ui_multiplier, entry.decimals);
  return renderTiles([
    renderTile({ key: 'shares', label: 'Shares outstanding', figureHtml: shares, noteHtml: sharesNote }),
    renderTile({ key: 'value', label: 'Value estimate', figureHtml: usd.figure, noteHtml: valueNote }),
    renderTile({ key: '24h', label: 'Net shares, 24 hours', figureHtml: net(summary.net_supply_24h), noteHtml: transfers(summary.issues_24h, summary.redeems_24h) }),
    renderTile({ key: '7d', label: 'Net shares, 7 days', figureHtml: net(summary.net_supply_7d), noteHtml: transfers(summary.issues_7d, summary.redeems_7d) }),
  ]);
}

/** The net is minted minus burned; the counts next to it are transfers, a different event class,
 * so the note names both. */
function transfers(issues: number, redeems: number): string {
  const n = (k: number, what: string) => `${k} ${what} transfer${k === 1 ? '' : 's'}`;
  return `Minted minus burned: ${n(issues, 'issuance')} and ${n(redeems, 'redemption')}`;
}

/** A series whose every value is 0 has nothing to plot: the axis would pad to negative ticks. */
function allZero(points: readonly { y: number | null }[]): boolean {
  const ys = points.flatMap((p) => (p.y === null ? [] : [p.y]));
  return ys.length > 0 && ys.every((y) => y === 0);
}

function noSupplyFigure(id: string, title: string): string {
  return `<figure class="chart" data-chart="${id}"><figcaption>${escapeHtml(title)}</figcaption><p class="muted">no supply outstanding</p></figure>`;
}

function renderCharts(entry: RegistryEntry, summary: TokenPageSummaryRow, figures: TokenFigures, series: TokenSeriesJson | null): string {
  if (!series || series.points.length === 0) return '<p class="muted">No daily series has been built for this token yet.</p>';
  const sharesPoints = series.points.map(([day, block, , shares]) => ({ x: dayToMs(day), y: shares as number | null, block }));
  const usdPoints = series.points.filter((p) => p[4] !== null).map(([day, block, , , usd]) => ({ x: dayToMs(day), y: usd, block }));
  const lastDailyX = sharesPoints[sharesPoints.length - 1].x;
  if (summary.state_as_of_time !== null && summary.state_as_of_block !== null && summary.total_supply !== null) {
    // The live point: the newest snapshot, only when it falls after the last daily point.
    const x = Date.parse(summary.state_as_of_time);
    if (x > lastDailyX) {
      sharesPoints.push({ x, y: scaled(sharesRaw(summary.total_supply, summary.ui_multiplier).toString(), entry.decimals), block: summary.state_as_of_block });
      if (figures.usd !== null && summary.total_supply !== '0') usdPoints.push({ x, y: figures.usd, block: summary.state_as_of_block });
    }
  }
  const notes: string[] = [];
  if (series.multiplier_from === null) notes.push('No multiplier has been observed for this token, so the line shows token supply.');
  else if (series.points[0][0] < series.multiplier_from) {
    notes.push(`Before ${series.multiplier_from} the multiplier was not recorded, so earlier days use the ${series.multiplier_from} value.`);
  }
  if (historyLoading(summary)) notes.push('The history of this token since launch is still being loaded, so earlier points may be missing from this chart until it is in.');
  else if (summary.history_status === 'mismatch') notes.push('The full history does not reconcile for this token, so earlier history may be missing from this chart.');
  notes.push('One point per UTC day; the last point is the latest reading.');
  const sharesBands = gapBands(sharesPoints, series.gaps);
  const usdBands = gapBands(usdPoints, series.gaps);
  const HATCH = 'Hatched: ledger gap.';
  if (sharesBands.length > 0) notes.push(HATCH);
  const sharesChart = allZero(sharesPoints) ? noSupplyFigure('shares', 'Shares outstanding') : renderLineChart({ id: 'shares', title: 'Shares outstanding', points: sharesPoints, bands: sharesBands, formatY: formatCompact, note: notes.join(' ') });
  const priced = feedForToken(entry.address) !== undefined;
  const usdChart = !priced
    ? '<p class="muted small">No Chainlink price feed for this token, so no value is charted.</p>'
    : allZero(usdPoints) ? noSupplyFigure('usd', 'Value estimate (USD)') : renderLineChart({
    id: 'usd',
    title: 'Value estimate (USD)',
    points: usdPoints,
    bands: usdBands,
    formatY: formatUsd,
    unit: 'usd',
    note: `Shown only for days with an on-chain price; never extrapolated.${usdBands.length > 0 ? ` ${HATCH}` : ''}`,
  });
  return `${sharesChart}${usdChart}${chartDataIsland({
    ...(allZero(sharesPoints) ? {} : { shares: toIsland('Shares', sharesPoints) }),
    ...(!priced || allZero(usdPoints) ? {} : { usd: toIsland('Value estimate', usdPoints) }),
  })}`;
}

/** The chart card: heading over the figures, each captioned on its own. The range buttons are
 * added per chart by the chart enhancement; without it each SVG shows the full series. */
function renderChartCard(entry: RegistryEntry, summary: TokenPageSummaryRow, figures: TokenFigures, series: TokenSeriesJson | null): string {
  return `<section class="card token-charts" id="supply-chart"><div class="card-head"><h2>Supply chart</h2></div>
${renderCharts(entry, summary, figures, series)}</section>`;
}

const EVENTS_SHOWN = 5;

function eventsTable(events: readonly EventRow[], decimals: number): string {
  const rows = events
    .map(
      (e) =>
        `<tr><td class="mono ev-block">${formatBlockCount(e.block)}</td><td class="ev-kind">${renderKind(e.kind)}</td><td class="ev-from">${renderAddressLink(e.from_addr, 'addr-chip')}</td><td class="ev-to">${renderAddressLink(e.to_addr, 'addr-chip')}</td><td class="num ev-val">${formatUnits(e.value, decimals)}</td><td class="ev-tx">${renderTxLink(e.tx_hash)}</td></tr>`
    )
    .join('\n');
  return `<div class="table-scroll"><table class="ev">
<thead><tr><th>Block</th><th>Type</th><th>From</th><th>To</th><th class="num">Value</th><th>Transaction</th></tr></thead>
<tbody>
${rows}
</tbody>
</table></div>`;
}

/** The events the table shows: an ordinary transfer between wallets is not issuance, so it is
 * left out. */
function shownEvents(events: readonly EventRow[]): EventRow[] {
  return events.filter((e) => e.kind !== 'transfer');
}

/** The newest five events, then the rest of the last 50 behind a disclosure that needs no
 * JavaScript. */
function renderEvents(all: readonly EventRow[], decimals: number): string {
  const events = shownEvents(all);
  if (events.length === 0) return '<p class="muted">no event observed yet for this token.</p>';
  const rest = events.slice(EVENTS_SHOWN);
  return `${eventsTable(events.slice(0, EVENTS_SHOWN), decimals)}${
    rest.length === 0 ? '' : `\n<details class="ev-more"><summary>Show ${rest.length} more (latest ${events.length} events)</summary>\n${eventsTable(rest, decimals)}\n</details>`
  }`;
}

function renderActivity(entry: RegistryEntry, summary: TokenPageSummaryRow, events: readonly EventRow[]): string {
  return `<section class="card" id="activity"><div class="card-head"><h2>Activity</h2></div>
<p class="muted small">Minted: supply created. Burned: supply destroyed. Issued: tokens moved out of a treasury or the emission address. Redeemed: tokens moved into the redemption address. The net figures at the top of the page are minted minus burned, at the current multiplier.</p>
<h3>Recent events</h3>
${renderEvents(events, entry.decimals)}
</section>`;
}

const LOOK_ALIKES_SHOWN = 4;

/** A whole address, never shortened: look-alikes can be generated to share the first and last
 * characters of the genuine one, so only the full string tells them apart. */
function fullAddress(address: string): string {
  return `<code class="addr-cmp">${escapeHtml(address.toLowerCase())}</code>`;
}

/** One known copy of this token, compared with the token this page is about. */
function lookAlikeCard(entry: RegistryEntry, i: ImpostorEntry): string {
  const ticker = escapeHtml(entry.ticker);
  const row = (k: string, bad: string, good: string) => `<tr><th scope="row">${k}</th><td class="lk-bad">${bad}</td><td class="lk-good">${good}</td></tr>`;
  return `<div class="lk"><div class="lk-h"><code>${escapeHtml(truncateAddress(i.address.toLowerCase()))}</code><a href="${escapeHtml(explorerAddressUrl(i.address))}">View on explorer</a></div>
<div class="table-scroll"><table class="cmp"><thead><tr><th></th><th scope="col">Look-alike</th><th scope="col">${ticker} (this page)</th></tr></thead><tbody>
${row('On-chain name', `&quot;${escapeHtml(i.name)}&quot;`, escapeHtml(entry.name))}
${row('Address', fullAddress(i.address), fullAddress(entry.address))}
</tbody></table></div></div>`;
}

/** Known copies of this token (impostors whose `mimics` is its address), only when there are any.
 * The registry's evidence text is not shown: the comparison says the same in this page's words. */
function renderLookAlikes(entry: RegistryEntry, impostors: readonly ImpostorEntry[]): string {
  if (impostors.length === 0) return '';
  const ticker = escapeHtml(entry.ticker);
  const n = impostors.length;
  const cards = impostors.map((i) => lookAlikeCard(entry, i));
  const rest = cards.slice(LOOK_ALIKES_SHOWN);
  const more = n - LOOK_ALIKES_SHOWN;
  return `<section class="card" id="look-alikes"><div class="card-head"><h2>Look-alikes</h2></div>
<div class="callout warn"><span class="check-dot" aria-hidden="true">!</span><p><strong>Other contracts on Robinhood Chain call themselves ${ticker}.</strong> They are not this token, whatever name or ticker they show. Before you buy or accept ${ticker}, compare the whole address with ${fullAddress(entry.address)}. A look-alike can be made to share its first and last characters, so checking only the ends is not enough.</p></div>
<div class="look">${cards.slice(0, LOOK_ALIKES_SHOWN).join('\n')}</div>${
    rest.length === 0 ? '' : `\n<details class="lk-more"><summary>Show ${more} more look-alike contract${more === 1 ? '' : 's'}</summary><div class="look">${rest.join('\n')}</div></details>`
  }
</section>`;
}

/** The token's published labels; no card at all when it has none. No label is published for any
 * token yet (public_labels, schema.sql, has no writer), so the page does not read them; the caller
 * passes none. */
function renderLabelsSection(labels: readonly string[] = []): string {
  if (labels.length === 0) return '';
  return `<section class="card" id="labels"><div class="card-head"><h2>Labels</h2></div><ul>${labels.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}</ul></section>`;
}

/** One read-only call under "Verify it yourself". `terms` names the strip cards that select it. */
interface VerifyCall {
  name: string;
  what: string;
  to: string;
  data: string;
  /** the signature `cast` decodes with */
  sig: string;
  terms: string[];
}

function verifyCalls(entry: RegistryEntry, feed: PriceFeed | undefined): VerifyCall[] {
  const token = entry.address;
  const calls: VerifyCall[] = [
    { name: 'totalSupply()', what: 'raw token supply', to: token, data: SELECTORS.totalSupply, sig: 'totalSupply()(uint256)', terms: ['supply', 'shares', 'value'] },
    { name: 'uiMultiplier()', what: 'the multiplier', to: token, data: SELECTORS.uiMultiplier, sig: 'uiMultiplier()(uint256)', terms: ['mult', 'shares'] },
  ];
  if (feed) {
    calls.push(
      { name: 'latestRoundData()', what: `the Chainlink price, ${feed.decimals} decimals, from the feed whose description() is "${feed.description}"`, to: feed.feed, data: SELECTORS.latestRoundData, sig: 'latestRoundData()(uint80,int256,uint256,uint256,uint80)', terms: ['price', 'value'] },
      { name: 'oraclePaused()', what: 'true during a corporate action, when no USD value is shown', to: token, data: SELECTORS.oraclePaused, sig: 'oraclePaused()(bool)', terms: ['price', 'value'] }
    );
  }
  return calls;
}

const blockTag = (block: number | null) => (block === null ? 'latest' : blockHex(block));

function rpcBody(c: VerifyCall, block: number | null): string {
  return `{"jsonrpc":"2.0","id":1,"method":"eth_call","params":[{"to":"${c.to}","data":"${c.data}"},"${blockTag(block)}"]}`;
}

function castCommand(c: VerifyCall, block: number | null): string {
  return `cast call ${c.to} \\\n  "${c.sig}" \\\n  --rpc-url ${DEFAULT_RPC}${block === null ? '' : ` --block ${block}`}`;
}

function curlCommand(c: VerifyCall, block: number | null): string {
  return `curl -s ${DEFAULT_RPC} \\\n  -H 'content-type: application/json' \\\n  -d '${rpcBody(c, block)}'`;
}

function commandBlock(cls: string, command: string, tab = ''): string {
  return `<div class="cmd${cls ? ` ${cls}` : ''}">${tab}${copyButton(command, 'Copy command')}<pre><code>${escapeHtml(command)}</code></pre></div>`;
}

function callBlock(c: VerifyCall, inner: string): string {
  return `<div class="call" data-terms="${c.terms.join(' ')}"><p class="call-h"><b>${escapeHtml(c.name)}</b>: <span class="muted">${escapeHtml(c.what)}</span></p>${inner}</div>`;
}

function term(key: string, name: string, label: string, figure: string, sub: string, result = false): string {
  return `<div class="term${result ? ' result' : ''}" data-term="${key}" data-name="${escapeHtml(name)}"><p class="t-l">${label}</p><p class="t-f">${figure}</p><p class="t-s">${sub}</p></div>`;
}

const op = (sym: string) => `<span class="op" aria-hidden="true">${sym}</span>`;
const pow10 = (n: number) => `10<sup>${n}</sup>`;

interface VerifyFacts {
  entry: RegistryEntry;
  summary: TokenPageSummaryRow;
  figures: TokenFigures;
  feed: PriceFeed | undefined;
  /** a USD value is shown, so the second equation and the price rows apply */
  priced: boolean;
}

/** The two equations behind the page's figures. Shares are token supply × the multiplier;
 * the value is token supply × the price, because the feed prices one token (the oracle folds the
 * multiplier into its price, see the methodology's Prices section). */
function renderEquations(f: VerifyFacts): string {
  const { entry, summary, figures } = f;
  const total = summary.total_supply!;
  const d = entry.decimals;
  const supply = term('supply', 'token supply, totalSupply()', 'Token supply', escapeHtml(formatAmount(total, d, 4)), `totalSupply ÷ ${pow10(d)}`);
  const mult =
    summary.ui_multiplier === null
      ? term('mult', 'multiplier, uiMultiplier()', 'Multiplier', '<span class="muted">not observed</span>', 'pegproof has not observed one, so shares are token supply')
      : term('mult', 'multiplier, uiMultiplier()', 'Multiplier', escapeHtml(formatAmount(summary.ui_multiplier, 18, 6)), `uiMultiplier ÷ ${pow10(18)}`);
  const sharesFig = total === '0' ? '<span class="muted">no supply outstanding</span>' : escapeHtml(formatAmount(sharesRaw(total, summary.ui_multiplier), d));
  const shares = term('shares', 'shares outstanding, totalSupply() and uiMultiplier()', 'Shares outstanding', sharesFig, 'shown on the page', true);
  const rows = [`<div class="eq-row">${supply}${op('×')}${mult}${op('=')}${shares}</div>`];
  if (f.priced && figures.price_usd !== null) {
    const price = term('price', 'price per token, latestRoundData()', 'Price per token', escapeHtml(formatPrice(figures.price_usd)), `${summary.price_decimals ?? f.feed?.decimals ?? '—'} decimals`);
    const value = term('value', 'value estimate, totalSupply() and latestRoundData()', 'Value estimate', usdParts(figures).figure, 'shown on the page', true);
    rows.push(`<div class="eq-row">${supply}${op('×')}${price}${op('=')}${value}</div>`);
  } else {
    const at = `at block ${formatBlockCount(summary.state_as_of_block!)}`;
    const why =
      total === '0'
        ? 'no supply outstanding.'
        : !f.feed
          ? 'there is no Chainlink price feed for this token, so no USD estimate is shown.'
          : figures.price_paused
            ? `the price is paused (corporate action) ${at}.`
            : `no on-chain price was read ${at}.`;
    rows.push(`<p class="eq-note">No value estimate: ${why}</p>`);
  }
  return `<div class="eq">${rows.join('')}</div>
<p class="eq-sel" hidden>Selected: <b></b>. The commands below read this value. Pick it again to show every call.</p>`;
}

/** The values to expect at the snapshot block. */
function renderExpect(f: VerifyFacts): string {
  const { entry, summary, figures } = f;
  const total = summary.total_supply!;
  const row = (label: string, value: string, means: string) =>
    `<li><span class="r-l">${label}</span><span class="r-v mono">${escapeHtml(value)}</span><span class="r-m">${means}</span></li>`;
  const rows = [row('totalSupply', total, `= ${escapeHtml(formatUnits(total, entry.decimals))} tokens`)];
  if (summary.ui_multiplier !== null) rows.push(row('uiMultiplier', summary.ui_multiplier, `= × ${escapeHtml(formatUnits(summary.ui_multiplier, 18))}`));
  if (f.feed && summary.price_answer !== null && figures.price_usd !== null) {
    rows.push(row('latestRoundData answer', summary.price_answer, `= ${escapeHtml(formatPrice(figures.price_usd))} per token (${summary.price_decimals ?? f.feed.decimals} decimals)`));
  }
  if (f.feed && summary.price_paused !== null) {
    rows.push(
      summary.price_paused === 1
        ? row('oraclePaused', 'true', 'a corporate action is in progress, so no USD value is shown')
        : row('oraclePaused', 'false', 'no corporate action in progress')
    );
  }
  return `<div class="expect"><h3>What you should see</h3>
<p class="muted small">at block <span class="mono">${formatBlockCount(summary.state_as_of_block!)}</span>; at &quot;latest&quot; the figures may have moved</p>
<ul class="expect-list">${rows.join('')}</ul></div>`;
}

function methodLabel(id: string, title: string, sub: string): string {
  return `<label class="mth" for="vm-${id}"><span class="m-body"><span class="m-t">${title}</span><span class="m-s">${sub}</span></span></label>`;
}

const step = (title: string, body: string) => `<li><span class="st-t">${title}</span>${body}</li>`;

/**
 * "Verify it yourself": how the figures are computed, then three ways to check them (block
 * explorer, a wallet or RPC console, the command line), and the values to expect. The method and
 * tool tabs are radio buttons with `:checked ~` rules, so they work without JavaScript; the
 * radios come first because a `~` rule only reaches later siblings. Every command is pinned to
 * the block the figures were read at.
 */
function renderVerify(entry: RegistryEntry, summary: TokenPageSummaryRow, figures: TokenFigures, origin: string): string {
  const ticker = escapeHtml(entry.ticker);
  const block = summary.state_as_of_block;
  const measured = block !== null && summary.total_supply !== null;
  const feed = feedForToken(entry.address);
  const priced = measured && feed !== undefined && figures.usd !== null && summary.total_supply !== '0';
  const facts: VerifyFacts = { entry, summary, figures, feed, priced };
  const calls = verifyCalls(entry, feed);
  const t = summary.total_supply;
  const exact =
    block === null || t === null
      ? '<span class="muted">not measured yet</span>'
      : t === '0'
        ? '<span class="muted">no supply outstanding</span>'
        : exactShares(t, summary.ui_multiplier, entry.decimals);
  const lead = feed
    ? 'Two numbers come from the token contract and one from Chainlink: token supply times the multiplier gives the shares, and token supply times the price gives the value. Pick a number, pick a way to check it.'
    : 'Two numbers come from the token contract: token supply times the multiplier gives the shares. Pick a number, pick a way to check it.';
  const atBlock = block === null ? 'the newest block' : `block ${formatBlockCount(block)}`;
  const feedLink = feed ? ` For the price, open the Chainlink feed ${renderAddressLink(feed.feed)} the same way and query latestRoundData.` : '';

  const explorer = `<div class="vm-panel vm-panel-explorer"><ol class="steps">
${step('Open the contract on the block explorer', `<span class="st-s">${renderAddressLink(entry.address)}: check that the address matches the one at the top of this page.</span>`)}
${step('Find its read tab (usually Contract, then Read Contract)', '<span class="st-s">Free, read-only buttons. No wallet needed.</span>')}
${step('Query each function and compare', `<span class="st-s">Query ${calls.filter((c) => c.to === entry.address).map((c) => escapeHtml(c.name.replace('()', ''))).join(', ')} and compare with what you should see. The explorer reads the newest block, so the figures may have moved since ${atBlock}.${feedLink}</span>`)}
</ol></div>`;

  const wallet = `<div class="vm-panel vm-panel-wallet"><ol class="steps">
${step('Connect to Robinhood Chain', `<span class="st-s">Chain ID 4663. Any public node works, for example <code>${DEFAULT_RPC}</code></span>`)}
${step(`Send these eth_calls${block === null ? '' : ` at ${atBlock}`} from your wallet&#39;s console or an RPC playground`, `<div class="calls">${calls.map((c) => callBlock(c, commandBlock('', rpcBody(c, block), '<p class="cmd-tab">eth_call JSON</p>'))).join('')}</div><span class="st-s">Read-only: they cost nothing and change nothing.</span>`)}
${step('Convert the hex answer and compare', `<span class="st-s">The answer is a hexadecimal number: convert it to decimal and compare it with what you should see.${feed ? ' For latestRoundData the price is the second 32-byte word.' : ''}</span>`)}
</ol></div>`;

  const scriptUrl = `${origin}/t/${encodeURIComponent(entry.ticker)}/verify.sh`;
  const everything = measured
    ? step('Or check everything at once', `<span class="st-s">One script reads the raw values at ${atBlock} and prints MATCH or DIFFERS for each, or NOT CHECKED when the node gives no answer. Then it prints ${priced ? 'the shares and the value estimate they give' : 'the shares they give'}.</span>${commandBlock('', `curl -fsSL ${scriptUrl} | sh`)}<span class="st-s">Read the script first if you prefer: it only makes eth_calls. <a href="${escapeHtml(scriptUrl)}">Open the script</a>.</span>`)
    : '';
  const cli = `<div class="vm-panel vm-panel-cli"><ol class="steps">
${step('Run the call for each number', `<div class="cmdset"><input class="vt-radio sr" type="radio" name="verify-tool" id="vt-cast" checked><input class="vt-radio sr" type="radio" name="verify-tool" id="vt-curl"><div class="cmd-tabs"><label for="vt-cast">cast (Foundry)</label><label for="vt-curl">curl</label></div><p class="cmd-hint muted small"><span class="hint-cast">cast needs Foundry installed.</span><span class="hint-curl">curl works in any terminal.</span></p><div class="calls">${calls.map((c) => callBlock(c, commandBlock('cmd-cast', castCommand(c, block)) + commandBlock('cmd-curl', curlCommand(c, block)))).join('')}</div></div>`)}
${everything}
</ol></div>`;

  const radios = ['explorer', 'wallet', 'cli'].map((m) => `<input class="vm-radio sr" type="radio" name="verify-method" id="vm-${m}"${m === 'cli' ? ' checked' : ''}>`).join('');
  const tabs = `<div class="vm-tabs">${methodLabel('explorer', 'Block explorer', 'No tools, just a browser')}${methodLabel('wallet', 'Wallet or RPC console', 'For people with a crypto wallet')}${methodLabel('cli', 'Command line', 'Foundry or curl, copy and paste')}</div>`;

  return `<section class="card verify" id="verify">
<h2>Check these numbers against the chain</h2>
<p class="verify-lead">${lead}</p>
${measured ? renderEquations(facts) : '<p class="muted">Not measured yet, so there is nothing to compare; the calls below read the newest block.</p>'}
<div class="exact"><p>Exact shares outstanding: ${exact}</p>${block === null ? '' : `<p class="muted small">at block ${formatBlockCount(block)}</p>`}</div>
<div class="methods">${radios}
${tabs}
<div class="vm-body"><div class="vm-panels">${explorer}
${wallet}
${cli}</div>
${measured ? renderExpect(facts) : ''}</div>
</div>
${renderReadAt(block, summary.state_as_of_time)}
</section>`;
}

/** Switches the commands to the call behind the figure a reader picks. Without it every call is
 * shown. */
export const VERIFY_SCRIPT = `(function () {
  var box = document.getElementById('verify');
  if (!box) return;
  var calls = box.querySelectorAll('.call[data-terms]');
  var sel = box.querySelector('.eq-sel');
  var selName = sel ? sel.querySelector('b') : null;
  var terms = box.querySelectorAll('.term[data-term]');
  function pick(term) {
    // Picking the figure already picked clears the choice: every call shows again.
    var key = term.classList.contains('on') ? null : term.getAttribute('data-term');
    terms.forEach(function (t) {
      var on = t.getAttribute('data-term') === key;
      t.classList.toggle('on', on);
      t.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    calls.forEach(function (c) { c.hidden = key !== null && (' ' + c.getAttribute('data-terms') + ' ').indexOf(' ' + key + ' ') === -1; });
    if (sel && selName) { selName.textContent = key === null ? '' : term.getAttribute('data-name'); sel.hidden = key === null; }
  }
  terms.forEach(function (t) {
    t.setAttribute('role', 'button');
    t.setAttribute('aria-pressed', 'false');
    t.tabIndex = 0;
    t.addEventListener('click', function () { pick(t); });
    t.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(t); } });
  });
})();`;

/** "Cite this page": the citation in a serif box and a copy button for JavaScript. The CSV is
 * linked once, in the header. */
function renderCiteCard(citation: string): string {
  return `<section class="card cite-card" id="cite"><div class="card-head"><h2>Cite this page</h2><span class="muted small">Data CC-BY-4.0</span></div>
<div class="cite-grid"><p class="cite-box">${escapeHtml(citation)}</p><div class="cite-actions">${copyButton(citation, 'Copy citation', 'btn copy-btn', 'Copy citation')}</div></div>
</section>`;
}

export function renderTokenPage(
  entry: RegistryEntry,
  summary: TokenPageSummaryRow,
  events: readonly EventRow[],
  impostors: readonly ImpostorEntry[],
  now: Date = new Date(),
  extra: { series?: TokenSeriesJson | null; origin?: string; stockTop?: string; coinbaseDetail?: string } = {}
): string {
  const origin = extra.origin ?? DEFAULT_ORIGIN;
  const series = extra.series ?? null;
  const t = asSiteSnapshotToken(summary);
  const figures = tokenFigures({
    ticker: entry.ticker,
    total_supply: summary.total_supply,
    decimals: entry.decimals,
    price_answer: summary.price_answer,
    price_decimals: summary.price_decimals,
    price_updated_at: summary.price_updated_at,
    price_paused: summary.price_paused,
    supply_7d_ago: summary.supply_7d_ago,
    supply_30d_ago: summary.supply_30d_ago,
  });
  const block = summary.state_as_of_block;
  const citation = `pegproof, "${displayName(entry.name)} (${entry.ticker}) supply", read at block ${block === null ? '—' : formatBlockCount(block)} (${summary.state_as_of_time === null ? 'not measured yet' : formatUtc(summary.state_as_of_time)}), ${origin}/t/${encodeURIComponent(entry.ticker)}, CC-BY-4.0`;

  const monitored = Boolean(extra.stockTop);
  const main = `<section class="card token-main" aria-label="Checks and figures">${renderVerdict(entry, summary, t, now)}${renderTokenTiles(entry, summary, figures)}</section>`;
  const chart = renderChartCard(entry, summary, figures, series);
  const lookAlikes = renderLookAlikes(entry, impostors);
  // Under a stock block (spec 2026-11-27 pages round) Robinhood's detail is folded, each fold
  // carrying the anchor its section had; a page without one is laid out as before.
  const body = monitored
    ? [
        extra.stockTop,
        fold('monitored', `Robinhood ${entry.ticker}: supply and full history`, `<section class="rh-token" aria-labelledby="monitored-h">\n${renderHero(entry, impostors.length, true)}\n${renderSupplyEquation(entry, summary, now)}\n<div class="token-grid">\n${main}\n</div>\n</section>`),
        fold('supply-chart', 'Charts: shares and value', chart),
        fold('activity', events.length > 0 ? `Activity: the latest ${events.length} events` : 'Activity', renderActivity(entry, summary, events)),
        lookAlikes ? fold('look-alikes', `Look-alikes of Robinhood's ${entry.ticker}`, lookAlikes) : '',
        renderLabelsSection(),
        fold('verify', 'Check these numbers against the chain', renderVerify(entry, summary, figures, origin)),
        extra.coinbaseDetail ?? '',
        fold('cite', 'Cite this page', renderCiteCard(citation)),
      ].join('\n')
    : [
        `${renderHero(entry, impostors.length, false)}\n<div class="token-grid">\n${main}\n${chart}\n</div>`,
        renderActivity(entry, summary, events),
        lookAlikes,
        renderLabelsSection(),
        renderVerify(entry, summary, figures, origin),
        renderCiteCard(citation),
      ].join('\n');

  return renderLayout(`pegproof — ${entry.ticker}`, body, {
    ...(block === null ? {} : { asOf: { block, time: summary.state_as_of_time } }),
    charts: true,
    script: VERIFY_SCRIPT,
    contents: tokenContents(entry, impostors.length, monitored),
    ...(monitored ? { current: '/compare' } : {}),
  });
}

/** A closed fold for one section: the fold carries the section's anchor (an old link or citation still
 * lands on it), the section inside loses its own copy of the id. */
function fold(id: string, summary: string, section: string): string {
  return `<details class="fold" id="${id}"><summary class="fold-h">${escapeHtml(summary)}</summary>\n${section.replace(` id="${id}"`, '')}\n</details>`;
}

/** The registry's `impostor` class is a look-alike on the pages; other classes read as they are. */
function classificationWord(classification: string): string {
  return classification === 'impostor' ? 'look-alike' : classification;
}

/** The page for an address that is a known look-alike (reachable by exact address only), no D1.
 * The registry's evidence is an internal note, so the page compares in its own words. */
export function renderImpostorPage(impostor: ImpostorEntry): string {
  const word = classificationWord(impostor.classification);
  const tracked = impostor.mimics
    ? REGISTRY.find((e) => e.address.toLowerCase() === impostor.mimics!.toLowerCase())
    : REGISTRY.find((e) => e.ticker === impostor.ticker);
  const trackedLine = tracked
    ? `<p>The tracked token with the ticker ${escapeHtml(tracked.ticker)} is <a href="${tokenHref(tracked.address)}">${escapeHtml(displayName(tracked.name))}</a>, at ${renderAddressLink(tracked.address)}.</p>`
    : '';
  const body = `<h2>${escapeHtml(impostor.name)}</h2>
<p>${renderAddressLink(impostor.address)}</p>
<div class="banner">Classification: ${escapeHtml(word)}. This address is not in the pegproof registry.</div>
<p>On-chain name: ${escapeHtml(impostor.name)}.</p>
${trackedLine}`;
  return renderLayout(`pegproof — ${impostor.ticker} (${word})`, body, {});
}

/** The page for another issuer's token (registry/sources/other-issuers/), no D1: what that issuer's
 * own list says, that pegproof does not check it, and Robinhood's token for the same stock. */
export function renderIssuerListedPage(token: OtherIssuerToken): string {
  const robinhood = REGISTRY.find((e) => e.ticker === token.underlying);
  const robinhoodLine = robinhood
    ? `<p>Robinhood&#39;s Stock Token for ${escapeHtml(token.underlying)} is <a href="${tokenHref(robinhood.address)}">${escapeHtml(displayName(robinhood.name))}</a>, at ${renderAddressLink(robinhood.address)}.</p>`
    : '';
  const stock = stockOfToken(token.address);
  const stockLine = stock ? `<p>Every issuer&#39;s token for ${escapeHtml(stock.ticker)}: <a href="/t/${escapeHtml(stock.key)}">${escapeHtml(stock.name)} across issuers</a>.</p>` : '';
  const body = `<h2>${escapeHtml(token.name)}</h2>
<p>${renderAddressLink(token.address)}</p>
<div class="banner">Not in the pegproof registry: this is not a Robinhood Stock Token. ${escapeHtml(token.issuer_name)} lists this address as its ${escapeHtml(token.ticker)} in its own published contract list (<a href="${escapeHtml(token.source)}">${escapeHtml(token.source.replace(/^https:\/\//, ''))}</a>, as of ${escapeHtml(token.as_of)}). pegproof does not check this token&#39;s supply.</div>
${robinhoodLine}
${stockLine}`;
  return renderLayout(`pegproof — ${token.ticker} (${token.issuer_name})`, body, {});
}

/** Chain names for pages; the lookup reads these chains. */
export const CHAIN_NAMES: Record<number, string> = { 1: 'Ethereum', 56: 'BNB Chain', 4663: 'Robinhood Chain', 8453: 'Base' };

/** The page for an address on another issuer's published list on a chain pegproof does not monitor
 * (Ethereum, BNB Chain), no D1: whose list, which chains, as of when, and the stock's page. */
export function renderListedElsewherePage(answer: LookupAnswer): string {
  const first = answer.matches[0]!;
  const chains = [...new Set(answer.matches.map((m) => CHAIN_NAMES[m.chain_id] ?? `chain ${m.chain_id}`))].join(', ');
  const host = first.list.source.replace(/^https:\/\//, '').replace(/\/.*$/, '');
  const stock = stockOfToken(answer.address);
  const stockLine = stock ? `<p>Every issuer&#39;s token for ${escapeHtml(stock.ticker)}: <a href="/t/${escapeHtml(stock.key)}">${escapeHtml(stock.name)} across issuers</a>.</p>` : '';
  const body = `<h2>${escapeHtml(first.name)}</h2>
<p><code>${escapeHtml(answer.address)}</code></p>
<div class="banner">Not in the pegproof registry: this is not a Robinhood Stock Token. ${escapeHtml(first.issuer_name)} lists this address as its ${escapeHtml(first.symbol)} on ${escapeHtml(chains)} in its own published list (<a href="${escapeHtml(first.list.source)}">${escapeHtml(host)}</a>, copied ${escapeHtml(first.list.as_of)}). pegproof does not check this token&#39;s supply yet.</div>
${stockLine}`;
  return renderLayout(`pegproof — ${first.symbol} (${first.issuer_name})`, body, {});
}

/** The page for a copy of another issuer's token, no D1. */
export function renderIssuerLookAlikePage(copy: OtherIssuerLookAlike, copied: OtherIssuerToken): string {
  const body = `<h2>${escapeHtml(copy.name)}</h2>
<p>${renderAddressLink(copy.address)}</p>
<div class="banner">Classification: look-alike. This address is not in the pegproof registry, and it is not in the published contract list of ${escapeHtml(copied.issuer_name)}.</div>
<p>On-chain name: ${escapeHtml(copy.name)}.</p>
<p>The address ${escapeHtml(copied.issuer_name)} lists as ${escapeHtml(copied.ticker)} is <a href="${tokenHref(copied.address)}">${escapeHtml(copied.name)}</a>, at ${renderAddressLink(copied.address)}.</p>`;
  return renderLayout(`pegproof — ${copy.ticker} (look-alike)`, body, {});
}

/** The page for a ticker several registry tokens share. */
export function renderAmbiguousTicker(candidates: readonly RegistryEntry[]): string {
  const body = `<p class="muted">The ticker is ambiguous. Several tokens use it:</p>
<ul>${candidates
    .map((e) => `<li><a href="${tokenHref(e.address)}">${escapeHtml(displayName(e.name))}</a>: <code>${escapeHtml(e.address)}</code></li>`)
    .join('\n')}</ul>`;
  return renderLayout('pegproof — ambiguous ticker', body, {});
}

/** The 404 page for a ticker or address no tracked token has: what was not found, near matches,
 * then the header search and the full list. */
/** `notInRegistry`: the caller resolved `param` as a canonical address and found it in neither the
 * registry nor the catalogue. Only then does the page give the address check's answer; every other
 * miss (a ticker, a non-canonical spelling such as `0X…`) stays "Token not found". */
export function renderUnknownToken(param: string, suggestions: readonly string[], notInRegistry = false): string {
  const did =
    suggestions.length > 0 ? `<p>Did you mean: ${suggestions.map((s) => `<a href="${tokenHref(s)}">${escapeHtml(s)}</a>`).join(', ')}</p>` : '';
  const body = notInRegistry
    ? `<h1>Not in the registry</h1>
<p><code class="addr-cmp">${escapeHtml(param.toLowerCase())}</code> is not one of Robinhood&#39;s ${REGISTRY.length} Stock Tokens in the pegproof registry, and it is not in pegproof&#39;s list of known look-alikes. That says nothing else about the contract.</p>
<p>Check another address on the <a href="/#check">home page</a>, or see <a href="/robinhood#all-tokens">all ${REGISTRY.length} tokens</a> on Robinhood&#39;s page.</p>`
    : `<h1>Token not found</h1>
<p>No tracked token has the ticker or address &quot;${escapeHtml(param)}&quot;.</p>
${did}
<p>Search by ticker or contract address above, or see <a href="/robinhood#all-tokens">all ${REGISTRY.length} tokens</a> on Robinhood&#39;s page.</p>`;
  return renderLayout('pegproof — unknown token', body, {});
}
