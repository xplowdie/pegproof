/**
 * The rosette, the control marks and the answer disclosure: five slices, one per question
 * (api/src/control.ts), drawn on the server as SVG coloured through the theme's variables; each
 * answer as a mark (diamond protected, dot one key, ring not read, or the status glyph for an open
 * question or an exception) with two or three words, the sentence and its sources a tap away.
 * Colour is never the only signal: the rosette carries its states in its label, the cell in words.
 */
import { MARK_WORDS, markWords, QUESTIONS, type Mark, type QuestionId } from '../control.js';
import type { AnswerSource } from '../issuer-facts.js';
import { escapeHtml } from './layout.js';
import type { UseLine } from '../record-of-use.js';
import { renderGlyph, renderProofStamp } from './status.js';
import { CHAIN_NAMES } from './token-page.js';

export interface Slice {
  question: QuestionId;
  mark: Mark;
  text: string;
  /** One short sentence for the home's table; the issuer page shows `text`. */
  summary: string;
  /** Two or three words for a table cell (control.ts shortAnswer). */
  short: string;
  sources: AnswerSource[];
  /** Whether the power was used, line by line (Robinhood's record of use, record-of-use.ts). */
  uses?: UseLine[];
}

const FILL: Record<Mark, string> = { green: '--match', orange: '--onekey', open: '--open', red: '--differs', grey: '--rosette' };

const R = 46;
const point = (deg: number): string => {
  const a = ((deg - 90) * Math.PI) / 180;
  return `${(R * Math.cos(a)).toFixed(2)} ${(R * Math.sin(a)).toFixed(2)}`;
};

/** Five 72° slices clockwise from the top, in the order of QUESTIONS, outlined so a rosette of
 * mostly unread slices (a fill close to the page) keeps its shape. */
export function renderRosette(slices: readonly Slice[], size: 44 | 60): string {
  const byQuestion = new Map(slices.map((s) => [s.question, s]));
  const marks = QUESTIONS.map((q) => byQuestion.get(q.id)?.mark ?? 'grey');
  // A pointer on a slice shows its question and short answer (the table beside it says the same,
  // so touch loses nothing); the svg's own label carries all five for a screen reader.
  const paths = marks
    .map((m, i) => {
      const title = `${QUESTIONS[i]!.text} ${byQuestion.get(QUESTIONS[i]!.id)?.short ?? 'Not read yet'}`;
      return `<path d="M0 0 L${point(i * 72)} A${R} ${R} 0 0 1 ${point((i + 1) * 72)} Z" style="fill:var(${FILL[m]})"><title>${escapeHtml(title)}</title></path>`;
    })
    .join('');
  const label = QUESTIONS.map((q, i) => `${q.text} ${markWords(q.id, marks[i]!)}`).join('; ');
  return `<svg class="rose" width="${size}" height="${size}" viewBox="-50 -50 100 100" role="img" aria-label="${escapeHtml(label)}">${paths}<circle r="47" class="rose-ring"/></svg>`;
}

const SHAPE: Partial<Record<Mark, string>> = { green: 'diamond', orange: 'dot', grey: 'ring' };

/** The mark in front of an answer; decorative, its words sit beside it. */
export function renderControlMark(mark: Mark): string {
  if (mark === 'open') return `<span class="cm cm-open" aria-hidden="true">${renderGlyph('open')}</span>`;
  if (mark === 'red') return `<span class="cm cm-differs" aria-hidden="true">${renderGlyph('differs')}</span>`;
  return `<span class="cm cm-${SHAPE[mark]}" aria-hidden="true"></span>`;
}

const shortAddress = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** Where an answer was read: the contract, its chain and block, linked, and the day. */
export function renderSourceLine(s: AnswerSource): string {
  const where = s.contract
    ? `contract ${shortAddress(s.contract)}${s.chain_id !== null ? ` on ${CHAIN_NAMES[s.chain_id] ?? `chain ${s.chain_id}`}` : ''}${s.block !== null ? ` at block ${s.block.toLocaleString('en-US')}` : ''}`
    : 'document';
  return `<a href="${escapeHtml(s.url)}">${escapeHtml(where)}</a>, read ${escapeHtml(s.read_on)}`;
}

/** The mark and the short words; tapping them opens the sentence (`summary` in a table, `text`
 * elsewhere) and its sources. A grey answer whose sentence only says what is missing ("not read
 * yet") has nothing more to open, so it is shown once, as plain words. */
/** The record of use under an answer; a table cell (`short`) leaves out the long address lists. */
export function renderUses(uses: readonly UseLine[] | undefined, short: boolean, now: Date): string {
  if (!uses || uses.length === 0) return '';
  const items = uses
    .map((u) => {
      const glyph = u.status === 'unchecked' ? `${renderGlyph('unchecked')} ` : '';
      const stampHtml = u.stamp ? renderProofStamp(u.stamp.block, u.stamp.time, now) : '';
      const page = !short && u.page ? `<p class="ans-more"><a href="${escapeHtml(u.page.href)}">${escapeHtml(u.page.text)}</a></p>` : '';
      return `<li>${glyph}${escapeHtml(u.text)}${stampHtml}${!short && u.detail ? u.detail : ''}${page}</li>`;
    })
    .join('');
  return `<ul class="ans-uses">${items}</ul>`;
}

export function renderSliceCell(s: Slice, short = false, now: Date = new Date()): string {
  const said = short ? s.summary : s.text;
  const head = `${renderControlMark(s.mark)}<span class="ans-short">${escapeHtml(s.short)}</span>`;
  if (s.mark === 'grey' && /^not /i.test(said) && !s.uses?.length) return `<div class="ans">${head}</div>`;
  const sources = s.sources.length ? `<p class="ans-src">${s.sources.map(renderSourceLine).join('; ')}</p>` : '';
  return `<details class="ans"><summary>${head}<span class="sr">: ${escapeHtml(markWords(s.question, s.mark))}</span></summary><div class="ans-body"><p>${escapeHtml(said)}</p>${renderUses(s.uses, short, now)}${sources}</div></details>`;
}

/** The stock page's grid cell: the same disclosure with the table's sentence. */
export function renderSliceShort(s: Slice | null): string {
  return s ? renderSliceCell(s, true) : '<span class="muted">—</span>';
}

const LEGEND_ORDER = ['green', 'orange', 'open', 'red', 'grey'] as const;
const legendItem = (m: Mark) => `<span>${renderControlMark(m)}${escapeHtml(MARK_WORDS[m])}</span>`;

/** The legend for the marks a table actually shows, in the legend's order. */
export function renderControlLegend(marks: readonly Mark[]): string {
  const used = LEGEND_ORDER.filter((m) => marks.includes(m));
  return used.length === 0 ? '' : `<p class="ctl-legend">${used.map(legendItem).join('')}</p>`;
}

export const CONTROL_LEGEND_HTML = `<p class="ctl-legend">${LEGEND_ORDER.map(legendItem).join('')}</p>`;
