/**
 * "On Solana" on /xstocks and /ondo: who holds each power over the issuer's Token-2022 mints, on how
 * many of them, how each key acts, and what the keys did in the last 24 hours. Facts as read; the
 * reader's limits are said where they matter (a creation is seen only when a watched key is an
 * account of its transaction).
 */
import type { NotableUse, SolIssuerSummary, SolKeyRow, UseGroup } from '../../../solana/src/core/summary.js';
import { POWER_FIELD, type Power } from '../../../solana/src/core/types.js';
import { escapeHtml, formatUtc } from './layout.js';

const REPO = 'https://github.com/xplowdie/token2022-powers';
export const LABEL: Record<Power, string> = {
  mint: 'Mint new tokens',
  freeze: 'Freeze an account',
  pause: 'Pause all transfers',
  delegate: "Move or burn any holder's tokens",
  multiplier: 'Change the multiplier',
  transfer_hook: 'Add a transfer hook',
  metadata: 'Change name and symbol',
};

const short = (k: string) => `${k.slice(0, 4)}…${k.slice(-4)}`;
const num = (n: number) => n.toLocaleString('en-US');
export const account = (k: string) => `<a href="https://solscan.io/account/${escapeHtml(k)}" title="${escapeHtml(k)}">${escapeHtml(short(k))}</a>`;
export const code = (k: string) => `<code title="${escapeHtml(k)}">${escapeHtml(short(k))}</code>`;

/** How a key acts: present tense in the key table ("signs directly"), past for one use ("signed directly"). */
export function via(v: string | null, past = false): string {
  if (!v) return past ? '' : 'not seen acting';
  if (v === 'direct') return past ? 'signed directly' : 'signs directly';
  if (v === 'squads') return 'through a Squads multisig';
  if (v === 'spl-multisig') return 'through an SPL multisig';
  return `through program ${escapeHtml(short(v.replace(/^program:/, '')))}`;
}

function keyRows(s: SolIssuerSummary): string {
  const out: string[] = [];
  for (const power of Object.keys(POWER_FIELD) as Power[]) {
    const rows = s.keys.filter((r) => r.power === power);
    if (rows.length === 0) continue;
    const allNone = rows.every((r) => r.key === null);
    rows.forEach((r: SolKeyRow, i) => {
      const head = i === 0 ? `<th scope="row"${rows.length > 1 ? ` rowspan="${rows.length}"` : ''}>${escapeHtml(LABEL[power])}</th>` : '';
      const symbols = r.symbols.length ? ` (${r.symbols.map(escapeHtml).join(', ')})` : '';
      const holder = r.key ? account(r.key) : allNone && power === 'delegate' ? 'No one: no permanent delegate' : power === 'delegate' ? 'No permanent delegate' : 'None set';
      const hookNote = power === 'transfer_hook' && r.key && s.hook_programs.length === 0 ? ' (none set today)' : '';
      // A key outside the watched powers has its transactions unread: say so, not that it is idle.
      const acts = !r.key ? '' : r.watched ? via(r.via) : 'not watched';
      out.push(`<tr>${head}<td>${holder}${hookNote}</td><td>${num(r.tokens)} of ${num(s.tokens)}${symbols}</td><td>${acts}</td></tr>`);
    });
  }
  return out.join('\n');
}

export const KIND_WORDS: Record<string, string> = {
  mint: 'minted',
  burn: 'burned from its own accounts',
  burn_from_other: 'burned from accounts of',
  transfer: 'moved tokens from its own accounts',
  transfer_from_other: 'moved tokens from accounts of',
  freeze: 'froze an account',
  thaw: 'thawed an account',
  pause: 'paused the token',
  resume: 'resumed the token',
  set_authority: 'handed a power to another key',
  multiplier_update: 'set a multiplier',
  other: 'ran another token instruction',
};

function useLine(g: UseGroup): string {
  const words = KIND_WORDS[g.kind] ?? escapeHtml(g.kind);
  const owner = g.kind.endsWith('_from_other') ? ` ${g.from_owner ? code(g.from_owner) : 'another owner'}` : '';
  const when = g.newest ? `, last ${formatUtc(g.newest * 1000)}` : '';
  const off = g.listed ? '' : ' (on a token not on the list)';
  return `<li>${code(g.key)} ${words}${owner}: ${num(g.count)} times${when}${off} <a href="https://solscan.io/tx/${escapeHtml(g.newest_signature)}">transaction</a></li>`;
}

/** One line of "Freezes, pauses and key changes": when, which key, what it did (to which account or
 * key, how many), on which token, and how the key acted. */
function notableLine(u: NotableUse): string {
  const when = u.block_time ? formatUtc(u.block_time * 1000) : `slot ${num(u.slot)}`;
  const token = u.symbol ? `<strong>${escapeHtml(u.symbol)}</strong>` : u.mint ? `${code(u.mint)} (not on the list)` : 'a token';
  const accounts = u.count > 1 ? `${num(u.count)} accounts` : `an account${u.from ? ` ${code(u.from)}` : ''}`;
  let what: string;
  switch (u.kind) {
    case 'freeze':
      what = `froze ${accounts} on ${token}`;
      break;
    case 'thaw':
      what = `thawed ${accounts} on ${token}`;
      break;
    case 'pause':
      what = `paused ${token}`;
      break;
    case 'resume':
      what = `resumed ${token}`;
      break;
    case 'set_authority': {
      const power = u.detail ? `the ${escapeHtml(u.detail)} authority` : 'an authority';
      what = u.new_authority ? `handed ${power} to ${code(u.new_authority)} on ${token}` : `removed ${power} on ${token}`;
      break;
    }
    default:
      what = `${escapeHtml(u.kind)} on ${token}`;
  }
  const how = u.via === 'unknown' ? '' : via(u.via, true);
  return `<li>${when} ${code(u.key)} ${what}${how ? ` ${how}` : ''} <a href="https://solscan.io/tx/${escapeHtml(u.signature)}">transaction</a></li>`;
}

export function renderSolanaSection(s: SolIssuerSummary): string {
  const missing = s.missing.length ? `<p>Not found on chain: ${s.missing.map(escapeHtml).join(', ')}.</p>` : '';
  const paused = `<p>Paused now: ${s.paused.length ? s.paused.map(escapeHtml).join(', ') : 'none'}. Multiplier changes in the last 24 hours: ${num(s.multiplier_changes_24h)}.</p>`;
  const more = (shown: number, total: number) => (total > shown ? `<p class="muted">… and ${num(total - shown)} more.</p>` : '');
  const uses = s.use_groups.length
    ? `<ul class="sol-uses">${s.use_groups.map(useLine).join('\n')}</ul>${more(s.use_groups.length, s.use_groups_total)}`
    : '<p class="muted">Nothing in the last 24 hours.</p>';
  const waiting = s.backlog.length ? `<p>Waiting to be read: ${s.backlog.map((b) => `${code(b.key)} ${num(b.waiting)} transactions`).join(', ')}.</p>` : '';
  const created = s.created_off_list.length
    ? `<p>Tokens created naming these keys and not on the list: ${s.created_off_list.map((u) => `${escapeHtml(u.detail ?? short(u.mint ?? ''))}${u.from ? `, paid by ${code(u.from)}` : ''} <a href="https://solscan.io/tx/${escapeHtml(u.signature)}">transaction</a>`).join('; ')} <span class="muted">(anyone can create a token naming a key; seen when a watched key is an account of the creating transaction)</span>.</p>`
    : '';
  const changes = s.changes.length
    ? `<ul class="sol-changes">${s.changes.map((c) => `<li>${escapeHtml(c.seen_at.slice(0, 10))} ${escapeHtml(c.symbol)}: ${escapeHtml(c.kind === 'missing' ? 'not found on chain' : c.kind === 'back' ? 'found again' : `${c.field} ${c.old ?? 'none'} → ${c.new ?? 'none'}`)}</li>`).join('\n')}</ul>`
    : '<p class="muted">No change since the first read.</p>';
  const changesMore = s.changes.length ? more(s.changes.length, s.changes_total) : '';
  const disagree = s.sources.disagree.length
    ? `<p><strong>Sources disagree:</strong> the two RPC providers gave different values on ${num(s.sources.disagree.length)} field(s) at two hourly checks in a row (last ${escapeHtml(formatUtc(s.sources.checked_at ?? ''))}): ${s.sources.disagree.slice(0, 5).map((d) => `${escapeHtml(short(d.mint))} ${escapeHtml(d.field)}`).join(', ')}.</p>`
    : '';
  return `<section id="on-solana" aria-labelledby="on-solana-h"><h2 id="on-solana-h">On Solana</h2>
<p class="muted">${num(s.tokens)} tokens · list as of ${escapeHtml(s.list_date)} · all tokens read every 10 minutes, keys watched every minute · last read ${escapeHtml(formatUtc(s.read_at))}</p>
<div class="table-scroll"><table class="facts"><thead><tr><th scope="col">Who can…</th><th scope="col">Key</th><th scope="col">Tokens</th><th scope="col">How the key acts</th></tr></thead><tbody>
${keyRows(s)}
</tbody></table></div>
${missing}${paused}${disagree}
<h3>What the keys did in the last 24 hours</h3>
${uses}
${waiting}${created}
<h3>Freezes, pauses and key changes</h3>
${s.notable.length ? `<ul class="sol-notable">${s.notable.map(notableLine).join('\n')}</ul>` : `<p class="muted">${s.backlog.length ? 'None in the transactions read so far.' : 'None since the keys were first watched.'}</p>`}
<h3>Changes</h3>
${changes}${changesMore}
<p>Re-run it yourself: <a href="${REPO}">token2022-powers</a> reads these powers from any Solana node, for any Token-2022 mint.</p>
</section>`;
}
