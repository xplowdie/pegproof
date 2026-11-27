// `npm run copycat:watch`: weekly search for contracts on Robinhood Chain that copy the ticker or
// name of a registry token, and the 24h activity of the copies already catalogued.
//
// What it does:
//   - searches DexScreener for each registry ticker and company name (plus a few generic terms),
//     one request per second, and looks up the pairs of every catalogued look-alike by address;
//   - keeps non-registry tokens whose symbol is a registry ticker, whose name contains a registry
//     company name, or whose name contains "Robinhood";
//   - reads name() and symbol() on-chain for the new ones (not in the catalogue, not reviewed, not
//     in another issuer's list in registry/sources/other-issuers/, not named like that issuer's
//     tokens: those go in their own section, "refresh that issuer's list"), at most MAX_VERIFY per
//     run, and proposes a class with the registry's own classifyCollider;
//   - writes a dated report and appends one row per token to a series CSV.
// It never edits the registry or the catalogue: a human reviews the report, adds confirmed copies
// to registry/data/known_impostors.json and deploys.
//
// Usage: npm run copycat:watch [-- --out DIR] [--limit N]
//   --out    where reports go (default .superpowers/copycat, which git ignores)
//   --limit  search only the first N registry tokens (a quick trial)

import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyCollider } from '../registry/src/build.js';
import { loadOtherIssuers, type OtherIssuerSource } from '../registry/src/other-issuers.js';
import { rpcFactsReader } from '../registry/src/verify.js';
import type { Address } from '../registry/src/types.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEX = 'https://api.dexscreener.com';
const CHAIN = 'robinhood';
const USER_AGENT = 'pegproof-copycat-watch/1 (weekly look-alike search)';
const GENERIC_QUERIES = ['Robinhood Token', 'Robinhood', 'Robinhood Stock', 'Tokenized Stock'];
const PACE_MS = 1000;
const MAX_VERIFY = 20;

export interface Official { ticker: string; name: string; address: string }
export interface DexToken { address: string; name?: string; symbol?: string }
export interface DexPair {
  chainId: string;
  pairAddress: string;
  dexId?: string;
  url?: string;
  baseToken: DexToken;
  quoteToken: DexToken;
  priceUsd?: string;
  priceNative?: string;
  volume?: { h24?: number };
  txns?: { h24?: { buys?: number; sells?: number } };
  liquidity?: { usd?: number; base?: number; quote?: number };
  pairCreatedAt?: number;
}
export type MatchReason = 'ticker' | 'name' | 'robinhood-in-name';
export interface Match { imitates: Official | null; reason: MatchReason }
export interface Copycat {
  address: string;
  name: string;
  symbol: string;
  imitates: string | null;
  reason: MatchReason;
  pairs: number;
  volH24: number;
  txnsH24: number;
  /** Twice the USD value of the other side of each pool: what DexScreener's liquidity would be
   * if the copy were priced by its pool rather than by itself. */
  realLiqUsd: number;
  firstPair: string | null;
}

/** 'NVIDIA • Robinhood Token' -> 'NVIDIA'. */
export function companyName(registryName: string): string {
  return registryName.replace(/\s*•\s*Robinhood Token\s*$/u, '').trim();
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Which registry token a non-registry token copies, and how; null when it copies none. */
export function matchCopycat(token: DexToken, officials: readonly Official[]): Match | null {
  const symbol = (token.symbol ?? '').trim().toUpperCase();
  const name = (token.name ?? '').trim().toLowerCase();
  const byTicker = officials.find((o) => o.ticker.toUpperCase() === symbol);
  if (byTicker) return { imitates: byTicker, reason: 'ticker' };
  for (const o of officials) {
    const company = companyName(o.name).toLowerCase();
    if (company.length >= 4 && new RegExp(`\\b${escapeRe(company)}\\b`, 'u').test(name)) return { imitates: o, reason: 'name' };
  }
  if (name.includes('robinhood')) return { imitates: null, reason: 'robinhood-in-name' };
  return null;
}

/** USD in the pool's other side, doubled; 0 when DexScreener gives no prices to derive it from. */
export function realLiquidityUsd(pair: DexPair): number {
  const quote = pair.liquidity?.quote;
  const usd = Number(pair.priceUsd);
  const native = Number(pair.priceNative);
  if (!quote || !(usd > 0) || !(native > 0)) return 0;
  return 2 * quote * (usd / native);
}

/** Folds the pairs seen into one row per non-registry token that copies a registry token. */
export function collectCopycats(pairs: Iterable<DexPair>, officials: readonly Official[]): Map<string, Copycat> {
  const registry = new Set(officials.map((o) => o.address.toLowerCase()));
  const out = new Map<string, Copycat>();
  for (const p of pairs) {
    if (p.chainId !== CHAIN) continue;
    for (const [tok, own] of [[p.baseToken, true], [p.quoteToken, false]] as const) {
      const key = tok.address.toLowerCase();
      if (registry.has(key)) continue;
      const m = matchCopycat(tok, officials);
      if (!m) continue;
      let c = out.get(key);
      if (!c) {
        c = { address: tok.address, name: tok.name ?? '', symbol: tok.symbol ?? '', imitates: m.imitates?.ticker ?? null,
          reason: m.reason, pairs: 0, volH24: 0, txnsH24: 0, realLiqUsd: 0, firstPair: null };
        out.set(key, c);
      }
      c.pairs += 1;
      c.volH24 += p.volume?.h24 ?? 0;
      c.txnsH24 += (p.txns?.h24?.buys ?? 0) + (p.txns?.h24?.sells ?? 0);
      // The pool's other side is only known for a pair the copy is the base of.
      if (own) c.realLiqUsd += realLiquidityUsd(p);
      if (p.pairCreatedAt) {
        const day = new Date(p.pairCreatedAt).toISOString().slice(0, 10);
        if (!c.firstPair || day < c.firstPair) c.firstPair = day;
      }
    }
  }
  return out;
}

/** Every address in the other issuers' lists (registry/sources/other-issuers/), lowercase: their own
 * tokens (whose names carry a registry company, such as "NVIDIA (Ondo Tokenized)") and the copies of
 * them already recorded there. They are not Robinhood copies, and api/scripts/gen-registry.ts refuses
 * any of them in the catalogue, so the report never proposes them. */
export function otherIssuerAddressSet(sources: readonly OtherIssuerSource[]): Set<string> {
  return new Set(sources.flatMap((s) => [...s.tokens, ...s.look_alikes].map((e) => e.address.toLowerCase())));
}

/** True when `name` has `phrase` as whole words, ignoring case. */
const hasWords = (name: string, phrase: string) => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(phrase.trim())}(?![\\p{L}\\p{N}])`, 'iu').test(name);

/** The issuer whose naming a token follows, or null. An issuer's list is a dated snapshot, so a
 * token it bridges later is not in it yet; its name and symbol still show whose it is: the issuer's
 * name or slug as words in the name ("NVIDIA (Ondo Tokenized)"), or the symbol suffix its own
 * tickers add to the underlying ("NVDAon"). */
export function otherIssuerOf(token: { name: string; symbol: string }, sources: readonly OtherIssuerSource[]): string | null {
  for (const s of sources) {
    if (hasWords(token.name, s.issuer_name) || hasWords(token.name, s.issuer)) return s.issuer_name;
    const suffixes = new Set(s.tokens.filter((t) => t.ticker.length > t.underlying.length && t.ticker.startsWith(t.underlying)).map((t) => t.ticker.slice(t.underlying.length)));
    for (const sfx of suffixes) {
      if (token.symbol.length > sfx.length && token.symbol.endsWith(sfx) && /^[A-Z0-9.]+$/.test(token.symbol.slice(0, -sfx.length))) return s.issuer_name;
    }
  }
  return null;
}

/** Copies not yet in the catalogue and not already reviewed, most traded first. */
export function newCopycats(found: Map<string, Copycat>, catalogued: ReadonlySet<string>, reviewed: ReadonlySet<string>): Copycat[] {
  return [...found.entries()]
    .filter(([a]) => !catalogued.has(a) && !reviewed.has(a))
    .map(([, c]) => c)
    .sort((x, y) => y.volH24 - x.volH24 || y.txnsH24 - x.txnsH24);
}

const usd = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;
/** On-chain and DexScreener strings are attacker-chosen: no pipes or newlines in a table cell. */
const cell = (s: string) => JSON.stringify(s.slice(0, 60)).replace(/\|/g, '\\|');

export interface Verified { address: string; name: string; symbol: string; proposed: 'impostor' | 'unknown' | null; error?: string }

export function renderReport(day: string, stats: { queries: number; failed: number; pairs: number }, fresh: Copycat[],
  verified: Map<string, Verified>, known: Copycat[], catalogued: number, possiblyOwn: { copy: Copycat; issuer: string }[] = []): string {
  const lines = [
    `# Copycat watch, ${day}`,
    '',
    `${stats.queries} DexScreener requests (${stats.failed} failed), ${stats.pairs} Robinhood Chain pairs seen. ` +
      `${fresh.length} new candidate(s); ${known.length} of ${catalogued} catalogued look-alikes have pairs.`,
    '',
    'Search returns at most 30 pairs per query, so this is a lower bound. 24h figures only. ' +
      '"Real liquidity" is twice the other side of the pool; DexScreener values a copy against its own price.',
    '',
    '## New candidates (review)',
    '',
  ];
  if (fresh.length === 0) lines.push('None.');
  else {
    lines.push('| Imitates | Match | Address | DexScreener name / symbol | On-chain name / symbol | Proposed | 24h vol | 24h txns | Real liq | First pair |',
      '|---|---|---|---|---|---|---|---|---|---|');
    for (const c of fresh) {
      const v = verified.get(c.address.toLowerCase());
      const chain = !v ? 'not read (over the per-run limit)' : v.error ? `read failed: ${v.error.slice(0, 60)}` : `${cell(v.name)} / ${cell(v.symbol)}`;
      lines.push(`| ${c.imitates ?? '-'} | ${c.reason} | ${c.address} | ${cell(c.name)} / ${cell(c.symbol)} | ${chain} | ${v?.proposed ?? '-'} | ${usd(c.volH24)} | ${c.txnsH24} | ${usd(c.realLiqUsd)} | ${c.firstPair ?? '-'} |`);
    }
  }
  if (possiblyOwn.length > 0) {
    lines.push('', "## Possibly another issuer's own token (refresh that issuer's list)", '',
      "Not a Robinhood copy candidate: the name or symbol follows another issuer's naming but the address is not in registry/sources/other-issuers/. " +
      "Check the issuer's published list; if it is there, update the source file, otherwise it is a copy of that issuer's token.", '',
      '| Issuer | Address | DexScreener name / symbol | 24h vol | 24h txns |', '|---|---|---|---|---|');
    for (const { copy: c, issuer } of possiblyOwn) lines.push(`| ${cell(issuer)} | ${c.address} | ${cell(c.name)} / ${cell(c.symbol)} | ${usd(c.volH24)} | ${c.txnsH24} |`);
  }
  lines.push('', '## Catalogued look-alikes, last 24h', '');
  if (known.length === 0) lines.push('None with pairs.');
  else {
    lines.push('| Imitates | Address | Name | 24h vol | 24h txns | Real liq |', '|---|---|---|---|---|---|');
    for (const c of [...known].sort((x, y) => y.volH24 - x.volH24)) {
      lines.push(`| ${c.imitates ?? '-'} | ${c.address} | ${cell(c.name)} | ${usd(c.volH24)} | ${c.txnsH24} | ${usd(c.realLiqUsd)} |`);
    }
  }
  lines.push('', 'To add a confirmed copy: registry/data/known_impostors.json (+ registry/sources/known-colliders.json), `npm run gen` in api/, tests, deploy. ' +
    'To silence a reviewed non-copy: add its address to reviewed.json next to this report.', '');
  return lines.join('\n');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function getJson(url: string): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { headers: { 'user-agent': USER_AGENT }, signal: AbortSignal.timeout(20_000) });
    if (res.status === 429 && attempt === 0) { await sleep(30_000); continue; }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const out = path.resolve(ROOT, outIdx >= 0 ? args[outIdx + 1]! : '.superpowers/copycat');
  const limIdx = args.indexOf('--limit');
  const limit = limIdx >= 0 ? Number(args[limIdx + 1]) : undefined;

  const officials = JSON.parse(await readFile(path.join(ROOT, 'registry/data/robinhood-chain.json'), 'utf8')) as Official[];
  const catalogue = JSON.parse(await readFile(path.join(ROOT, 'registry/data/known_impostors.json'), 'utf8')) as { address: string }[];
  const catalogued = new Set(catalogue.map((e) => e.address.toLowerCase()));
  await mkdir(out, { recursive: true });
  const reviewedFile = path.join(out, 'reviewed.json');
  const reviewed = new Set<string>(existsSync(reviewedFile)
    ? (JSON.parse(await readFile(reviewedFile, 'utf8')) as { address: string }[]).map((e) => e.address.toLowerCase())
    : []);

  const queries = [...new Set([...officials.slice(0, limit).flatMap((o) => [o.ticker, companyName(o.name)]), ...GENERIC_QUERIES])];
  const pairs = new Map<string, DexPair>();
  let failed = 0;
  const add = (ps: unknown) => {
    for (const p of (Array.isArray(ps) ? ps : []) as DexPair[]) if (p?.chainId === CHAIN && p.pairAddress) pairs.set(p.pairAddress.toLowerCase(), p);
  };
  for (const [i, q] of queries.entries()) {
    try { add(((await getJson(`${DEX}/latest/dex/search?q=${encodeURIComponent(q)}`)) as { pairs?: unknown }).pairs); } catch { failed++; }
    if (i % 100 === 0) console.error(`${i}/${queries.length} searches, ${pairs.size} pairs`);
    await sleep(PACE_MS);
  }
  for (const a of catalogued) {
    try { add(await getJson(`${DEX}/token-pairs/v1/${CHAIN}/${a}`)); } catch { failed++; }
    await sleep(PACE_MS);
  }

  const found = collectCopycats(pairs.values(), officials);
  const otherSources = await loadOtherIssuers(path.join(ROOT, 'registry/sources/other-issuers'));
  const candidates = newCopycats(found, new Set([...catalogued, ...otherIssuerAddressSet(otherSources)]), reviewed);
  const fresh: Copycat[] = [];
  const possiblyOwn: { copy: Copycat; issuer: string }[] = [];
  for (const c of candidates) {
    const issuer = otherIssuerOf(c, otherSources);
    if (issuer) possiblyOwn.push({ copy: c, issuer }); else fresh.push(c);
  }
  const known = [...found.entries()].filter(([a]) => catalogued.has(a)).map(([, c]) => c);

  const read = rpcFactsReader();
  const verified = new Map<string, Verified>();
  for (const c of fresh.slice(0, MAX_VERIFY)) {
    const key = c.address.toLowerCase();
    try {
      const f = await read(c.address as Address);
      const o = officials.find((x) => x.ticker === c.imitates);
      verified.set(key, { address: c.address, name: f.name, symbol: f.symbol, proposed: o ? classifyCollider(f.name, f.symbol, o.name, o.ticker) : null });
    } catch (e) {
      verified.set(key, { address: c.address, name: '', symbol: '', proposed: null, error: String((e as Error).message ?? e) });
    }
    await sleep(500);
  }

  const day = new Date().toISOString().slice(0, 10);
  const stats = { queries: queries.length + catalogued.size, failed, pairs: pairs.size };
  await writeFile(path.join(out, `${day}.md`), renderReport(day, stats, fresh, verified, known, catalogued.size, possiblyOwn));
  await writeFile(path.join(out, `${day}.json`), JSON.stringify({ day, stats, fresh, possiblyOwn, verified: [...verified.values()], known }, null, 2) + '\n');
  const series = path.join(out, 'series.csv');
  if (!existsSync(series)) await writeFile(series, 'day,address,imitates,catalogued,pairs,vol_h24,txns_h24,real_liq_usd\n');
  await appendFile(series, [...found.entries()].map(([a, c]) =>
    [day, c.address, c.imitates ?? '', catalogued.has(a) ? 1 : 0, c.pairs, c.volH24.toFixed(2), c.txnsH24, c.realLiqUsd.toFixed(2)].join(',') + '\n').join(''));
  console.log(`copycat watch ${day}: ${fresh.length} new, ${known.length}/${catalogued.size} catalogued seen, ${failed} failed requests; report ${path.join(out, `${day}.md`)}`);
}

if (path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1] ?? '')) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
