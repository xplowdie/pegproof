/**
 * The home page (spec 2026-11-26-home-first-screen): a first screen for someone new to tokenized
 * stocks. Title and search; how big the market is and each issuer's value; one card per issuer with
 * its answers in plain words; what happened this week. Pure: the route reads (one statement, plus one
 * per switch on) and builds the rows, events and figures. The five-issuer table (renderIssuerTable)
 * is /compare's.
 */
import type { ControlRow } from '../comparison.js';
import { QUESTIONS, markWords, type Mark, type QuestionId } from '../control.js';
import type { SiteEvent } from '../events.js';
import type { HomeFigures } from '../home-figures.js';
import { ISSUER_NAMES } from '../lookup.js';
import type { IssuerId } from '../pill-types.js';
import { renderControlLegend, renderControlMark, renderRosette, type Slice } from './control.js';
import { EXPLORER_TX } from './pills.js';
import { money } from './home-page.js';
import { escapeHtml, renderLayout } from './layout.js';
import { renderCheckStamp, renderGlyph } from './status.js';
import { monoClass } from './theme.js';
import { matrixTabs, type MostIssuers, type TopStock } from '../top-stocks.js';
import { renderStockMatrix, renderTopStocks } from './stock-matrix.js';

export const NO_LIST = 'The issuer publishes no list of its token addresses, so none of these can be answered from the chain.';
const COLUMNS: Record<QuestionId, string> = { create: 'Who mints', change: 'Code change', freeze: 'Freeze', multiplier: 'Multiplier', supply: 'Supply adds up' };
const MONO: Record<IssuerId, string> = { robinhood: 'R', xstocks: 'x', ondo: 'O', coinbase: 'C', bstocks: 'b' };
const WEEK_DAYS = 7;
const WEEK_EVENTS = 5;
const QUIET_EVENTS = 3;

function renderRow(r: ControlRow): string {
  const cells = r.slices
    ? r.slices
        .map((s) => `<td><div class="ans">${renderControlMark(s.mark)}<span class="ans-short">${escapeHtml(s.short)}</span><span class="sr">: ${escapeHtml(markWords(s.question, s.mark))}</span></div>${s.question === 'supply' ? '' : `<p class="ans-plain">${escapeHtml(s.summary)}</p>`}</td>`)
        .join('')
    : `<td colspan="5"><div class="ans">${renderControlMark('grey')}<span>${escapeHtml(NO_LIST)}</span></div></td>`;
  const rose = renderRosette(r.slices ?? [], 44);
  const value = r.value ? escapeHtml(money(r.value.usd)) : '—';
  return `<tr data-issuer="${r.id}"><th scope="row" class="ctl-iss"><a href="${escapeHtml(r.page)}">${escapeHtml(r.name)}</a><small>${escapeHtml(r.where)}</small></th><td>${rose}</td>${cells}<td class="num">${value}</td></tr>`;
}

/** The five issuers with their rosettes and, per question, the short answer and its sentence (/compare). */
export function renderIssuerTable(rows: readonly ControlRow[]): string {
  const head = QUESTIONS.map((q) => `<th scope="col">${escapeHtml(COLUMNS[q.id])}</th>`).join('');
  const marks: Mark[] = rows.flatMap((r) => (r.slices ? r.slices.map((s) => s.mark) : ['grey' as const]));
  return `<section id="control" aria-labelledby="control-h">
<h2 id="control-h">Who controls each issuer's tokens</h2>
<div class="table-scroll"><table class="ctl-table">
<thead><tr><th scope="col">Issuer</th><th scope="col">Control</th>${head}<th scope="col" class="num">Value</th></tr></thead>
<tbody>
${rows.map(renderRow).join('\n')}
</tbody></table></div>
<p class="muted small">Rosette slices clockwise from the top: who mints, code change, freeze, multiplier, supply. ${marketLine(rows)}</p>
${renderControlLegend(marks)}
</section>`;
}

const EVENT_CHAIN: Partial<Record<SiteEvent['issuer'], number>> = { robinhood: 4663, coinbase: 8453 };
const TX = /^0x[0-9a-f]{64}$/;

function txLinks(e: SiteEvent): string {
  const base = EVENT_CHAIN[e.issuer] ? EXPLORER_TX[EVENT_CHAIN[e.issuer]!] : undefined;
  const txs = base ? e.txs.filter((t) => TX.test(t)) : [];
  if (!txs.length) return '';
  return ` <span class="ctl-txs">${txs.map((t) => `<a href="${base}${t}">${t.slice(0, 6)}…${t.slice(-4)}</a>`).join(' ')}</span>`;
}

function stateTag(e: SiteEvent): string {
  return e.state === 'red'
    ? ` <span class="ctl-tag st-differs">${renderGlyph('differs')} exception</span>`
    : e.state === 'open'
      ? ` <span class="ctl-tag st-open">${renderGlyph('open')} open question</span>`
      : '';
}

/** One event as a list item; shared with /events (with its transactions) and the issuer pages. */
export function renderEventItem(e: SiteEvent, withTxs = false): string {
  const who = e.symbol ? `${e.symbol} (${ISSUER_NAMES[e.issuer]})` : ISSUER_NAMES[e.issuer];
  const text = e.href ? `<a href="${escapeHtml(e.href)}">${escapeHtml(e.text)}</a>` : escapeHtml(e.text);
  return `<li><span class="ctl-day">${escapeHtml(e.day)}</span><b>${escapeHtml(who)}</b><span>${text}${stateTag(e)}${withTxs ? txLinks(e) : ''}</span></li>`;
}

export function renderEventList(events: readonly SiteEvent[], withTxs = false): string {
  return events.length ? `<ul class="ctl-events">${events.map((e) => renderEventItem(e, withTxs)).join('')}</ul>` : '<p class="muted">Nothing seen yet.</p>';
}

function marketLine(rows: readonly ControlRow[]): string {
  const src = rows.find((r) => r.value)?.value;
  return src ? `Market data from ${escapeHtml(src.source)}, ${escapeHtml(src.day)}; not checked by pegproof.` : 'Market values are not available yet.';
}

function tile(label: string, figure: string, note: string): string {
  return `<div class="tile"><p class="tile-label">${escapeHtml(label)}</p><p class="tile-fig">${escapeHtml(figure)}</p><p class="tile-note">${escapeHtml(note)}</p></div>`;
}

function renderFigures(rows: readonly ControlRow[], f: HomeFigures): string {
  const valued = rows.filter((r) => r.value);
  const total = valued.reduce((s, r) => s + r.value!.usd, 0);
  const max = Math.max(0, ...valued.map((r) => r.value!.usd));
  const bars = valued
    .map((r) => {
      const pct = max > 0 ? Math.max(1, Math.round((r.value!.usd / max) * 100)) : 0;
      return `<li class="vbar" data-issuer="${r.id}"><span class="vbar-name">${escapeHtml(r.name)}</span><span class="vbar-track" aria-hidden="true"><span class="vbar-fill" style="width:${pct}%"></span></span><span class="vbar-val">${escapeHtml(money(r.value!.usd))}</span></li>`;
    })
    .join('');
  return `<section class="figures" id="figures" aria-label="Key figures"><div class="tiles">
${tile('Value on-chain', valued.length ? money(total) : '—', `${valued.length} issuer${valued.length === 1 ? '' : 's'}`)}
${tile('Stocks tokenized', f.stocks.total.toLocaleString('en-US'), `${f.stocks.every.count.toLocaleString('en-US')} ${f.stocks.every.label} published lists`)}
${tile('Copycat tokens', f.copycats.total.toLocaleString('en-US'), `${f.copycats.week.toLocaleString('en-US')} new this week`)}
</div>
<h2 class="small-h">Value by issuer</h2>
<ul class="vbars">${bars}</ul>
<p class="muted small">${marketLine(rows)}</p>
</section>`;
}

/** The supply line of a card: Robinhood's from the full-history check (with its proof stamp), the others' from their supply slice. */
function supplyLine(r: ControlRow, f: HomeFigures, now: Date): string {
  const line = (mark: Mark, words: string) => `<p class="card-supply">${renderControlMark(mark)}<span class="sr">${escapeHtml(markWords('supply', mark))}: </span>${escapeHtml(words)}</p>`;
  if (r.id === 'robinhood') {
    const eq = f.equation;
    if (!eq) return line('grey', 'Supply not checked yet');
    const n = (x: number) => x.toLocaleString('en-US');
    const stamp = renderCheckStamp(eq.blocks, eq.time, now);
    if (eq.status === 'differs') return line('red', `Supply: ${n(eq.mismatch)} of ${n(eq.total)} differ from their history`) + stamp;
    if (eq.status === 'adds') return line('green', `Supply matches history: ${n(eq.match)} of ${n(eq.total)}`) + stamp;
    const parts = [eq.pending > 0 ? `${n(eq.pending)} not checked yet` : '', eq.loading > 0 ? `${n(eq.loading)} still loading ${eq.loading === 1 ? 'its' : 'their'} history` : ''].filter(Boolean);
    return line('grey', `Supply: ${parts.join('; ') || 'not checked yet'}`) + stamp;
  }
  const s = r.slices?.find((x) => x.question === 'supply');
  if (!s || s.mark === 'grey') return line('grey', s && s.short !== 'Not checked yet' ? `Supply: ${s.short.toLowerCase()}` : 'Supply not checked yet');
  if (s.mark === 'green') return line('green', `Supply matches history: ${s.short}`);
  if (s.mark === 'red') return line('red', `Supply: ${s.short} from their history`);
  return line(s.mark, `Supply: ${s.short.toLowerCase()}`);
}

function answerLine(s: Slice): string {
  return `<li>${renderControlMark(s.mark)}<span class="sr">${escapeHtml(markWords(s.question, s.mark))}: </span><span>${escapeHtml(s.summary)}</span></li>`;
}

function renderCard(r: ControlRow, f: HomeFigures, now: Date): string {
  const value = r.value ? `<span class="card-val">${escapeHtml(money(r.value.usd))}</span>` : '';
  const lines = r.slices
    ? `<ul class="card-answers">${r.slices.filter((s) => s.question === 'create' || s.question === 'change').map(answerLine).join('')}</ul>`
    : `<p class="muted">${escapeHtml(NO_LIST)}</p>`;
  return `<article class="iss-card" data-issuer="${r.id}">
<div class="card-head"><span class="${monoClass(r.id)}" aria-hidden="true">${MONO[r.id]}</span><div class="card-id"><h3><a href="${escapeHtml(r.page)}">${escapeHtml(r.name)}</a></h3><small>${escapeHtml(r.where)}</small></div>${value}${renderRosette(r.slices ?? [], 44)}</div>
${lines}
${supplyLine(r, f, now)}
</article>`;
}

/** One event as the home's "This week" shows it: the day, its plain sentence linked, its state. */
export function renderPlainItem(e: SiteEvent): string {
  const text = e.href ? `<a href="${escapeHtml(e.href)}">${escapeHtml(e.plain)}</a>` : escapeHtml(e.plain);
  return `<li><span class="ctl-day">${escapeHtml(e.day)}</span><span>${text}${stateTag(e)}</span></li>`;
}

function renderWeek(events: readonly SiteEvent[], open: number, now: Date): string {
  const from = new Date(now.getTime() - (WEEK_DAYS - 1) * 86_400_000).toISOString().slice(0, 10);
  const week = events.filter((e) => e.day >= from).slice(0, WEEK_EVENTS);
  const shown = week.length ? week : events.slice(0, QUIET_EVENTS);
  const items = shown.map(renderPlainItem).join('');
  return `<section id="events" aria-labelledby="events-h">
<h2 id="events-h">${week.length ? 'This week' : 'Recently'}</h2>
<p class="muted small">${open.toLocaleString('en-US')} open question${open === 1 ? '' : 's'}: looked at, not explained yet</p>
${items ? `<ul class="ctl-events week">${items}</ul>` : '<p class="muted">Nothing seen yet.</p>'}
<p><a href="/events">All events</a></p>
<p><a href="/compare">Every stock and which issuers list it</a></p>
</section>`;
}

export function renderControlHome(input: { rows: ControlRow[]; events: SiteEvent[]; figures: HomeFigures; now: Date; stocks?: TopStock[]; most?: MostIssuers }): string {
  const stocks = input.stocks ?? [];
  const f = input.figures;
  const marks: Mark[] = input.rows.flatMap((r) => (r.slices ? r.slices.map((s) => s.mark) : ['grey' as const]));
  const body = `<section class="home-hero">
<div class="home-top"><h1>Tokenized stocks, today</h1>
<form class="home-search" action="/search" method="get" role="search"><label class="sr" for="hq">Find a stock</label><input id="hq" name="q" placeholder="Find a stock: Tesla, NVDA, Apple…" autocomplete="off" spellcheck="false"><button type="submit">Search</button></form></div>
<p class="ctl-lede">Five issuers turn real company shares into tokens. Here is how big each one is and who controls it.</p>
<p class="muted">Free to read, no account. pegproof has no token. <a href="/methodology">How we check</a></p>
</section>
${renderFigures(input.rows, f)}
<section id="issuers" aria-labelledby="issuers-h">
<h2 id="issuers-h">Who controls each issuer's tokens</h2>
<div class="iss-cards">
${input.rows.map((r) => renderCard(r, f, input.now)).join('\n')}
</div>
<p class="muted small">Rosette slices clockwise from the top: who mints, code change, freeze, multiplier, supply.</p>
${renderControlLegend(marks)}
</section>
${stocks.length && input.most ? renderTopStocks(stocks, f.stocks.total, input.most) : ''}
${renderStockMatrix(matrixTabs(stocks), input.rows)}
${renderWeek(input.events, f.open, input.now)}`;
  return renderLayout('pegproof — tokenized stocks, today', body, { current: '/' });
}
