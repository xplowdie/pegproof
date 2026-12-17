/**
 * Fetches Ondo's and xStocks' published token lists into curated/issuer-lists/ as dated, gzipped
 * copies, and writes the manifest (sha256 and size of each uncompressed file). Network; run by hand
 * before a release, then `npm run gen`. Replaces the previous copies.
 *   npm run lists:fetch
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { readXstocksPages, type Manifest, type ManifestEntry } from './issuer-lists-build.js';

const ROOT = fileURLToPath(new URL('../../curated/issuer-lists/', import.meta.url).href);
const UA = { 'user-agent': 'pegproof-lists/1 (+https://pegproof.com)' };
const ONDO_DOCS = 'https://docs.ondo.finance/addresses';
const XSTOCKS_API = 'https://api.xstocks.fi/api/v2/public/assets';
const MAX_PAGES = 40;

async function get(url: string): Promise<Uint8Array> {
  const res = await fetch(url, { headers: UA, redirect: 'follow' });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

function store(path: string, bytes: Uint8Array): ManifestEntry['files'][number] {
  writeFileSync(ROOT + path, gzipSync(bytes, { level: 9 }));
  return { path, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
}

const now = new Date().toISOString();
const day = now.slice(0, 10);

// Ondo publishes the CSV through a file-host link on its docs page; the manifest keeps the docs page.
const docs = new TextDecoder().decode(await get(ONDO_DOCS));
const link = /https:\/\/www\.dropbox\.com\/scl\/fi\/[^"\\<> ]*EXTERNAL-Ondo-GM-Tokens[^"\\<> ]*\.csv\?[^"\\<> `]*/.exec(docs)?.[0];
if (!link) throw new Error(`ondo: no CSV link on ${ONDO_DOCS}`);
const csvUrl = link.replace(/&amp;/g, '&').replace(/\\u0026/g, '&').replace(/([?&])dl=0/, '$1dl=1');
const csv = await get(csvUrl);

const xs = await readXstocksPages((page, size) => get(`${XSTOCKS_API}?page=${page}&pageSize=${size}`), {
  maxPages: MAX_PAGES,
  pause: () => new Promise((r) => setTimeout(r, 1000)),
});
for (const s of xs.skipped) console.log(`lists:fetch: xstocks pages of ${s.size} repeated ${s.repeated.join(', ')}; read again`);

// Both lists are read before either copy is replaced, so a failed read leaves the previous copies whole.
rmSync(ROOT + 'ondo', { recursive: true, force: true });
mkdirSync(ROOT + 'ondo', { recursive: true });
const ondo: ManifestEntry = { url: ONDO_DOCS, fetched_at: now, files: [store(`ondo/${day}.csv.gz`, csv)] };
rmSync(ROOT + 'xstocks', { recursive: true, force: true });
mkdirSync(ROOT + `xstocks/${day}`, { recursive: true });
const xfiles = xs.pages.map((bytes, page) => store(`xstocks/${day}/p${page}.json.gz`, bytes));
const manifest: Manifest = { ondo, xstocks: { url: XSTOCKS_API, fetched_at: new Date().toISOString(), files: xfiles } };
writeFileSync(ROOT + 'manifest.json', JSON.stringify(manifest, null, 2) + '\n');
console.log(`lists:fetch: ondo 1 file, xstocks ${xfiles.length} pages of ${xs.size} -> curated/issuer-lists/ (${day})`);
