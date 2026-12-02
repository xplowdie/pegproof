/**
 * Read-only probe for the Solana level-1 open facts (plan task 1): every listed xStocks and Ondo mint
 * once, the key sets they share, and what each watched key's newest transactions did. Every call is
 * paced and bounded; the RPC URL (its key is in it) comes from the environment and is never printed.
 *
 *   SOLANA_RPC="$(tr -d '\n' < ~/.config/pegproof/solana-rpc-helius)" npx tsx scripts/probe.ts --fixtures <dir>
 *   SOLANA_RPC="$(tr -d '\n' < ~/.config/pegproof/solana-rpc-chainstack)" npx tsx scripts/probe.ts --one-chunk <out.json>
 */
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const LISTS = join(HERE, '../../curated/issuer-lists');
const RPC = process.env.SOLANA_RPC ?? '';
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const PACE_MS = 150;
const TX_PER_KEY = 100;
const TX_PER_MULTIPLIER_KEY = 30;
const MAX_WATCHED_KEYS = 10;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Issuer = 'xstocks' | 'ondo';
interface Listed { issuer: Issuer; symbol: string; mint: string }

function lists(): Listed[] {
  const out: Listed[] = [];
  const xdir = join(LISTS, 'xstocks/2026-11-26');
  for (const f of readdirSync(xdir).filter((n) => n.endsWith('.json.gz'))) {
    const page = JSON.parse(gunzipSync(readFileSync(join(xdir, f))).toString('utf8'));
    for (const a of page.nodes) for (const d of a.deployments ?? []) if (d.network === 'Solana') out.push({ issuer: 'xstocks', symbol: a.symbol, mint: d.address });
  }
  const csv = gunzipSync(readFileSync(join(LISTS, 'ondo/2026-11-26.csv.gz'))).toString('utf8').split(/\r?\n/).filter(Boolean);
  const head = splitCsv(csv[0]);
  const iSym = head.indexOf('Symbol');
  const iSol = head.indexOf('Solana Deployed Address');
  for (const line of csv.slice(1)) {
    const cells = splitCsv(line);
    if (cells[iSol]) out.push({ issuer: 'ondo', symbol: cells[iSym], mint: cells[iSol] });
  }
  return out;
}

/** Ondo's CSV quotes names that contain commas. */
function splitCsv(line: string): string[] {
  const cells: string[] = [];
  let cur = '';
  let quoted = false;
  for (const ch of line) {
    if (ch === '"') quoted = !quoted;
    else if (ch === ',' && !quoted) { cells.push(cur); cur = ''; }
    else cur += ch;
  }
  cells.push(cur);
  return cells;
}

let calls = 0;
async function rpc(method: string, params: unknown[]): Promise<{ result: any; bytes: number }> {
  await sleep(PACE_MS);
  calls++;
  const res = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: calls, method, params }) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
  const body = JSON.parse(text);
  if (body.error) throw new Error(`${method}: ${body.error.message ?? JSON.stringify(body.error)}`);
  return { result: body.result, bytes: text.length };
}

function powers(acc: any) {
  if (!acc) return { program: 'missing' } as Record<string, unknown>;
  const program = acc.owner === TOKEN_2022 ? 'token-2022' : acc.owner === 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' ? 'spl-token' : 'other';
  const info = acc.data?.parsed?.info ?? {};
  const ex: Record<string, any> = Object.fromEntries((info.extensions ?? []).map((e: any) => [e.extension, e.state ?? {}]));
  return {
    program,
    mint: info.mintAuthority ?? null,
    freeze: info.freezeAuthority ?? null,
    pause: ex.pausableConfig?.authority ?? null,
    paused: ex.pausableConfig?.paused ?? null,
    delegate: ex.permanentDelegate?.delegate ?? null,
    multiplier: ex.scaledUiAmountConfig?.authority ?? null,
    hook: ex.transferHook?.authority ?? null,
    hookProgram: ex.transferHook?.programId ?? null,
    metadata: ex.tokenMetadata?.updateAuthority ?? null,
    defaultState: ex.defaultAccountState?.accountState ?? null,
    extensions: Object.keys(ex).sort().join(','),
  } as Record<string, unknown>;
}

const short = (k: unknown) => (typeof k === 'string' ? `${k.slice(0, 4)}…${k.slice(-4)}` : String(k));

/** Token-2022 instructions (outer and inner) whose info names `key` in a field, and whether `key` signed. */
function classify(tx: any, key: string): { types: string[]; signed: boolean; failed: boolean } {
  const keys = tx.transaction.message.accountKeys as { pubkey: string; signer: boolean }[];
  const signed = keys.some((k) => k.pubkey === key && k.signer);
  const all = [...tx.transaction.message.instructions, ...(tx.meta?.innerInstructions ?? []).flatMap((x: any) => x.instructions)];
  const types: string[] = [];
  for (const ins of all) {
    if (ins.programId !== TOKEN_2022 || typeof ins.parsed !== 'object') continue;
    const info = ins.parsed.info ?? {};
    const field = Object.entries(info).find(([, v]) => v === key)?.[0];
    if (field) types.push(`${ins.parsed.type}(${field})`);
  }
  return { types, signed, failed: tx.meta?.err != null };
}

async function main() {
  if (!RPC) throw new Error('set SOLANA_RPC');
  const args = process.argv.slice(2);
  const all = lists();
  const oneChunk = args.indexOf('--one-chunk');
  if (oneChunk >= 0) {
    const chunk = all.filter((m) => m.issuer === 'xstocks').slice(0, 100);
    const { result } = await rpc('getMultipleAccounts', [chunk.map((m) => m.mint), { encoding: 'jsonParsed', commitment: 'confirmed' }]);
    writeFileSync(args[oneChunk + 1], JSON.stringify(result));
    console.log(`one chunk: ${result.value.length} accounts at slot ${result.context.slot}`);
    return;
  }
  const fx = args.indexOf('--fixtures') >= 0 ? args[args.indexOf('--fixtures') + 1] : null;
  if (fx) mkdirSync(fx, { recursive: true });

  const out: string[] = ['# Solana level 1: facts read once', '', `Lists: 26 Nov copies. ${all.length} mints (xStocks ${all.filter((m) => m.issuer === 'xstocks').length}, Ondo ${all.filter((m) => m.issuer === 'ondo').length}), ${new Set(all.map((m) => m.mint)).size} distinct.`, ''];

  // 1. Every mint once.
  const states = new Map<string, Record<string, unknown>>();
  const bytes: number[] = [];
  let slotMin = Infinity;
  for (let i = 0; i < all.length; i += 100) {
    const chunk = all.slice(i, i + 100);
    const { result, bytes: b } = await rpc('getMultipleAccounts', [chunk.map((m) => m.mint), { encoding: 'jsonParsed', commitment: 'confirmed' }]);
    bytes.push(b);
    slotMin = Math.min(slotMin, result.context.slot);
    result.value.forEach((acc: any, j: number) => states.set(chunk[j].mint, powers(acc)));
    if (fx && i === 0) writeFileSync(join(fx, 'mints-chunk.json'), JSON.stringify(result));
  }
  out.push(`## 1. Every mint (${bytes.length} getMultipleAccounts calls, slot ≥ ${slotMin})`, '', `Response bytes per call: min ${Math.min(...bytes)}, max ${Math.max(...bytes)}, total ${bytes.reduce((a, b) => a + b, 0)}.`, '');
  const watched = new Map<string, { issuer: Issuer; powers: Set<string>; tokens: number }>();
  const multiplierKeys = new Map<string, Issuer>();
  for (const issuer of ['xstocks', 'ondo'] as const) {
    const mine = all.filter((m) => m.issuer === issuer);
    const byProgram = new Map<string, number>();
    const sets = new Map<string, string[]>();
    const paused: string[] = [];
    const hooks: string[] = [];
    for (const m of mine) {
      const p = states.get(m.mint)!;
      byProgram.set(String(p.program), (byProgram.get(String(p.program)) ?? 0) + 1);
      if (p.program === 'missing') continue;
      const set = ['mint', 'freeze', 'pause', 'delegate', 'multiplier', 'hook', 'metadata'].map((f) => `${f}=${short(p[f])}`).join(' ');
      sets.set(set, [...(sets.get(set) ?? []), m.symbol]);
      if (p.paused === true) paused.push(m.symbol);
      if (p.hookProgram) hooks.push(`${m.symbol}:${short(p.hookProgram)}`);
      for (const f of ['mint', 'freeze', 'pause', 'delegate'] as const) {
        const k = p[f];
        if (typeof k !== 'string') continue;
        const w = watched.get(k) ?? { issuer, powers: new Set<string>(), tokens: 0 };
        w.powers.add(f);
        w.tokens++;
        watched.set(k, w);
      }
      if (typeof p.multiplier === 'string') multiplierKeys.set(p.multiplier, issuer);
    }
    out.push(`### ${issuer}`, '', `By program: ${[...byProgram].map(([k, v]) => `${k} ${v}`).join(', ')}.`, '', `Key sets (${sets.size}):`, '');
    for (const [set, syms] of [...sets].sort((a, b) => b[1].length - a[1].length)) out.push(`- ${syms.length} tokens: ${set}${syms.length <= 5 ? ` (${syms.join(', ')})` : ''}`);
    const missing = mine.filter((m) => states.get(m.mint)!.program === 'missing').map((m) => m.symbol);
    out.push('', `Missing accounts: ${missing.length ? missing.join(', ') : 'none'}. Paused: ${paused.length ? paused.join(', ') : 'none'}. Transfer hook programs: ${hooks.length ? hooks.join(', ') : 'none'}.`, '');
    const extSets = new Map<string, number>();
    for (const m of mine) { const e = String(states.get(m.mint)!.extensions ?? ''); extSets.set(e, (extSets.get(e) ?? 0) + 1); }
    out.push(`Extension sets: ${[...extSets].map(([k, v]) => `${v} × [${k}]`).join('; ')}.`, '');
  }

  // 2. What each watched key did in its newest transactions.
  const keys = [...watched].sort((a, b) => b[1].tokens - a[1].tokens);
  out.push(`## 2. Watched keys (${keys.length} distinct; the ${Math.min(keys.length, MAX_WATCHED_KEYS)} with most tokens read)`, '');
  const plan: { key: string; label: string; n: number }[] = keys.slice(0, MAX_WATCHED_KEYS).map(([k, w]) => ({ key: k, label: `${w.issuer} ${[...w.powers].join('+')} on ${w.tokens} token-powers`, n: TX_PER_KEY }));
  for (const [k, issuer] of multiplierKeys) if (!watched.has(k)) plan.push({ key: k, label: `${issuer} multiplier only`, n: TX_PER_MULTIPLIER_KEY });
  const saved = new Set<string>();
  const multiplierUpdates: { mint: string; t: number }[] = [];
  for (const { key, label, n } of plan) {
    const { result: sigs } = await rpc('getSignaturesForAddress', [key, { limit: 1000, commitment: 'finalized' }]);
    const times = sigs.map((s: any) => s.blockTime).filter(Boolean);
    const span = times.length > 1 ? (Math.max(...times) - Math.min(...times)) / 86400 : 0;
    const newest = times.length ? new Date(Math.max(...times) * 1000).toISOString().slice(0, 16) : '-';
    const counts = new Map<string, number>();
    let reference = 0, failed = 0, read = 0;
    for (const s of sigs.slice(0, n)) {
      const { result: tx } = await rpc('getTransaction', [s.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'finalized' }]);
      if (!tx) continue;
      read++;
      const c = classify(tx, key);
      if (c.failed) failed++;
      const acting = c.signed && c.types.length > 0;
      if (!acting) reference++;
      const label2 = acting ? c.types.join('+') : c.types.length ? `reference:${c.types.join('+')}` : 'reference';
      counts.set(label2, (counts.get(label2) ?? 0) + 1);
      for (const ins of [...tx.transaction.message.instructions, ...(tx.meta?.innerInstructions ?? []).flatMap((x: any) => x.instructions)]) {
        if (ins.programId === TOKEN_2022 && /multiplier/i.test(ins.parsed?.type ?? '')) multiplierUpdates.push({ mint: ins.parsed.info?.mint ?? '?', t: tx.blockTime });
      }
      const name = `${acting ? c.types[0].replace(/\(.*$/, '') : 'reference'}${c.failed ? '-failed' : ''}`;
      if (fx && !saved.has(name)) { saved.add(name); writeFileSync(join(fx, `cand-${name}-${short(key).replace('…', '_')}.json`), JSON.stringify({ _signature: s.signature, _key: key, ...tx })); }
    }
    out.push(`### ${short(key)}: ${label}`, '', `Signatures (limit 1000): ${sigs.length}, newest ${newest} UTC, span ${span.toFixed(1)} days, ~${span ? (sigs.length / span).toFixed(1) : '-'} per day. Read ${read} newest: ${reference} only reference the key, ${failed} failed.`, '');
    for (const [k, v] of [...counts].sort((a, b) => b[1] - a[1])) out.push(`- ${v} × ${k}`);
    out.push('');
  }

  // 3. Multiplier updates seen.
  if (multiplierUpdates.length) {
    const ts = multiplierUpdates.map((u) => u.t);
    const span = (Math.max(...ts) - Math.min(...ts)) / 86400;
    out.push('## 3. Multiplier updates seen', '', `${multiplierUpdates.length} updates on ${new Set(multiplierUpdates.map((u) => u.mint)).size} mints over ${span.toFixed(2)} days.`, '');
  } else out.push('## 3. Multiplier updates seen', '', 'None among the transactions read.', '');
  out.push(`Calls made: ${calls}.`);
  console.log(out.join('\n'));
}

main().catch((e) => { console.error(String(e).replace(RPC, '[rpc]').replace(/api-key=[^&\s"]+/g, 'api-key=[rpc]')); process.exit(1); });
