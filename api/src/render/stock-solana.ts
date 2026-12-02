/**
 * "On Solana" on a stock's page (/t/{KEY}): one card per Solana token of the stock on Ondo's and
 * xStocks' lists, with the key of each power and how it acts, the supply as read and the newest use of a
 * watched key. Shown beside the comparison, not in it (spec 2026-12-02-solana-by-stock). Facts as read;
 * a failed read keeps the list's facts and says so.
 */
import type { ListedSolanaMint } from '../issuer-lists.js';
import { ISSUER_LISTS_AS_OF } from '../issuer-lists.gen.js';
import { ISSUER_NAMES } from '../lookup.js';
import type { SolStockMint, SolStockView } from '../sol-read.js';
import { formatAmount, formatUnits } from './format.js';
import { escapeHtml, formatUtc, possessive, SIDEBAR_ISSUERS } from './layout.js';
import { account, code, KIND_WORDS, LABEL, via } from './solana-section.js';
import { monoClass } from './theme.js';

/** The data a stock page needs; null on the page when Solana is off or the stock has no listed mint. */
export interface StockSolana {
  mints: readonly ListedSolanaMint[];
  /** null: the Solana database could not be read. */
  view: SolStockView | null;
}

const acts = (v: SolStockView, key: string): string => {
  const how = v.via[key];
  return how === 'not watched' ? 'not watched' : via(how ?? null);
};

function powerRows(v: SolStockView, s: SolStockMint): string {
  const p = s.state!;
  const row = (label: string, key: string | null, none: string, extra = '') =>
    `<tr><th scope="row">${escapeHtml(label)}</th><td>${key ? account(key) : escapeHtml(none)}${extra}</td><td>${key ? acts(v, key) : ''}</td></tr>`;
  const paused = p.paused === true ? ' (paused now)' : p.paused === false ? ' (not paused)' : '';
  const multiplier = s.multiplier_now ? ` (now ${escapeHtml(s.multiplier_now)})` : '';
  return [
    row(LABEL.mint, p.mint_authority, 'None set'),
    row(LABEL.freeze, p.freeze_authority, 'None set'),
    row(LABEL.pause, p.pause_authority, 'None set', paused),
    row(LABEL.delegate, p.permanent_delegate, 'No permanent delegate'),
    row(LABEL.multiplier, p.multiplier_authority, 'None set', multiplier),
  ].join('\n');
}

function newestUse(m: ListedSolanaMint, s: SolStockMint): string {
  const u = s.newest_use;
  if (!u) return '<p>Newest use of a watched key on this token: none seen since the keys were first watched.</p>';
  const decimals = s.state?.decimals;
  // One use's amount exactly, as stock-page.ts shows a supply difference: rounded, a small mint read as "minted 0".
  const amount = u.amount && decimals != null ? ` ${formatUnits(u.amount, decimals)} ${escapeHtml(m.symbol)}` : '';
  const when = u.block_time ? `, ${escapeHtml(formatUtc(u.block_time * 1000))}` : '';
  const how = u.via === 'unknown' ? '' : via(u.via, true);
  // As the issuer section's lines: a take from another holder names that holder's account owner.
  const owner = u.kind.endsWith('_from_other') ? ` ${u.from_owner ? code(u.from_owner) : 'another owner'}` : '';
  const words = u.kind === 'create_mint' ? 'created this token' : `${KIND_WORDS[u.kind] ?? escapeHtml(u.kind)}${owner}`;
  return `<p>Newest use of a watched key on this token: ${account(u.key)} ${words}${amount}${when}${how ? ` ${how}` : ''} <a href="https://solscan.io/tx/${escapeHtml(u.signature)}">transaction</a></p>`;
}

function card(m: ListedSolanaMint, view: SolStockView | null, s: SolStockMint | undefined): string {
  const mono = SIDEBAR_ISSUERS.find((i) => i.href === `/${m.issuer}`)?.mono ?? m.issuer.charAt(0);
  const program = s?.state ? (s.state.program === 'token-2022' ? 'Token-2022' : s.state.program) : null;
  const head = `<div class="sc-head"><span class="${monoClass(m.issuer)}" aria-hidden="true">${escapeHtml(mono)}</span><p><b>${escapeHtml(ISSUER_NAMES[m.issuer])}</b> <span class="sc-sym">${escapeHtml(m.symbol)}</span><br><span class="sc-chains">Solana${program ? ` · ${escapeHtml(program)}` : ''}</span></p></div>
<p><a href="https://solscan.io/token/${escapeHtml(m.mint)}"><code class="sc-addr">${escapeHtml(m.mint)}</code></a></p>`;
  const links = `<p class="sc-source"><a href="/v1/solana/${escapeHtml(m.mint)}">Its last 50 uses and changes (JSON)</a> · <a href="/${escapeHtml(m.issuer)}#on-solana">${escapeHtml(possessive(ISSUER_NAMES[m.issuer]))} keys on all its Solana tokens</a></p>`;
  let body: string;
  if (!view) body = '<p class="sc-state">The Solana reading is not available right now.</p>';
  else if (!s?.state) body = '<p class="sc-state">Not read yet.</p>';
  else {
    const supply = s.supply !== null && s.state.decimals !== null ? `<p>Supply as read: ${formatAmount(s.supply, s.state.decimals)} ${escapeHtml(m.symbol)}, before the multiplier; not checked against a history.</p>` : '';
    body = `<div class="table-scroll"><table class="facts"><thead><tr><th scope="col">Who can…</th><th scope="col">Key</th><th scope="col">How the key acts</th></tr></thead><tbody>
${powerRows(view, s)}
</tbody></table></div>
${supply}${newestUse(m, s)}`;
  }
  return `<li class="version" id="solana-${escapeHtml(m.issuer)}">
${head}
${body}
${links}
</li>`;
}

export function renderStockSolana(sol: StockSolana): string {
  const { mints, view } = sol;
  const names = [...new Set(mints.map((m) => possessive(ISSUER_NAMES[m.issuer])))];
  const asOf = [...new Set(mints.map((m) => ISSUER_LISTS_AS_OF[m.issuer]))].join(', ');
  const read = view?.read_at ? `; last read ${escapeHtml(formatUtc(view.read_at))}` : '';
  const byMint = new Map((view?.mints ?? []).map((s) => [s.mint, s]));
  return `<section id="on-solana" aria-labelledby="on-solana-h">
<h2 id="on-solana-h">On Solana</h2>
<p class="muted">${escapeHtml(`From ${names.join(' and ')} published list${names.length > 1 ? 's' : ''}, copied ${asOf}`)}. Every listed token is read every 10 minutes and its mint, freeze, pause and delegate keys are watched every minute${read}. Not part of the comparison above.</p>
<ol class="versions sol-versions">
${mints.map((m) => card(m, view, byMint.get(m.mint))).join('\n')}
</ol>
</section>`;
}
