/**
 * Builds the compiled issuer lists from the dated copies in curated/issuer-lists/ (pure: the caller
 * reads and unzips the files). Every copy must match its manifest hash, keep the pinned shape and
 * hold at least its floor of rows, so a list that moves, changes shape or comes back empty stops the
 * build instead of shipping an empty or partial lookup.
 */
import { createHash } from 'node:crypto';
import { SOLANA_ADDRESS } from '../../solana/src/core/types.js';
import type { BStocksSymbol, ListColumns, ListedSolanaMint, ListedToken, SolanaColumns } from '../src/issuer-lists.js';

export interface ManifestEntry {
  /** The page that publishes the list (for Ondo the docs page, not the file host's link). */
  url: string;
  fetched_at: string;
  /** Paths under curated/issuer-lists/; sha256 and bytes are of the uncompressed content. */
  files: { path: string; sha256: string; bytes: number }[];
}
export interface Manifest {
  ondo: ManifestEntry;
  xstocks: ManifestEntry;
}
export interface BStocksFile {
  source: string;
  read_on: string;
  symbols: BStocksSymbol[];
}
export interface BuiltLists {
  tokens: ListedToken[];
  asOf: { ondo: string; xstocks: string; bstocks: string };
  sources: { ondo: string; xstocks: string; bstocks: string };
  /** Every Solana deployment, with its underlying stock: the Solana Worker reads these mints, the api
   * joins them to stock pages (solana-stocks.ts). */
  solana: ListedSolanaMint[];
  /** Deployments on chains not read, per issuer and network. */
  dropped: Record<string, number>;
  bstocks: BStocksFile;
}

/** Ondo's CSV columns as of 2026-11-09. A change fails the build until this is updated on purpose. */
export const ONDO_HEADER = [
  'Name', 'Symbol', 'CoinGecko API ID', 'CMC UCID', 'Ethereum Deployed Address', 'BSC Deployed Address',
  'Solana Deployed Address', 'HyperEVM Deployed Address', 'Robinhood Chain Deployed Address', 'Etherscan Contract',
  'Etherscan Token', 'BscScan Contract', 'BscScan Token', 'SolScan Token', 'HyperEVMScan Contract', 'HyperEVMScan Token',
  'Robin Etherscan Contract', 'Robin Etherscan Token', 'Link to image (svg)', 'Link to image (png)', 'Stock Name',
  'Stock Ticker', 'Type Detail', 'Type', 'Sector / Taxonomy', 'ISIN', 'Description', 'Etherscan Descriptions',
] as const;
/** The xStocks asset fields the build reads. */
export const XSTOCKS_FIELDS = ['id', 'name', 'symbol', 'underlyingSymbol', 'underlyingIsin', 'underlying', 'deployments'] as const;
/**
 * Page sizes tried in turn (the API's maximum is 100). It pages by offset, and a pass can send a row at a page
 * boundary twice and never send another; a different size moves the boundaries.
 */
export const XSTOCKS_PAGE_SIZES = [100, 99, 97] as const;
/** Rows below which a copy is refused (11-09: Ondo 458, xStocks 1,516). */
export const FLOORS = { ondo: 400, xstocks: 1_400 };

const ONDO_CHAINS: [column: (typeof ONDO_HEADER)[number], chainId: number | null, network: string][] = [
  ['Ethereum Deployed Address', 1, 'Ethereum'],
  ['BSC Deployed Address', 56, 'BSC'],
  ['Robinhood Chain Deployed Address', 4663, 'Robinhood Chain'],
  ['Solana Deployed Address', null, 'Solana'],
  ['HyperEVM Deployed Address', null, 'HyperEVM'],
];
const XSTOCKS_CHAINS: Record<string, number> = { Ethereum: 1, BinanceSmartChain: 56 };
const EVM = /^0x[0-9a-fA-F]{40}$/;

/** RFC 4180: quoted fields may hold commas, doubled quotes and line breaks. A leading BOM is dropped. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const s = text.replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') (field += '"'), i++;
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') row.push(field), (field = '');
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field), rows.push(row), (row = []), (field = '');
    } else field += c;
  }
  if (field !== '' || row.length > 0) row.push(field), rows.push(row);
  return rows;
}

function verified(issuer: string, entry: ManifestEntry, files: ReadonlyMap<string, Uint8Array>): Uint8Array[] {
  if (entry.files.length === 0) throw new Error(`${issuer}: the manifest lists no file`);
  return entry.files.map((f) => {
    const bytes = files.get(f.path);
    if (!bytes) throw new Error(`${issuer}: ${f.path} is missing`);
    const sha = createHash('sha256').update(bytes).digest('hex');
    if (sha !== f.sha256 || bytes.length !== f.bytes) throw new Error(`${issuer}: ${f.path} does not match its manifest hash`);
    return bytes;
  });
}

function atFloor(issuer: string, rows: number, floor: number): void {
  if (rows === 0) throw new Error(`${issuer}: the list is empty`);
  if (rows < floor) throw new Error(`${issuer}: ${rows} rows, fewer than the floor of ${floor}`);
}

const nonEmpty = (s: string | undefined) => (s && s.trim() !== '' ? s.trim() : null);

function hasAddressKey(v: unknown): boolean {
  if (Array.isArray(v)) return v.some(hasAddressKey);
  if (v && typeof v === 'object') return Object.entries(v).some(([k, x]) => k.toLowerCase().includes('address') || hasAddressKey(x));
  return false;
}

export function buildIssuerLists(
  manifest: Manifest,
  files: ReadonlyMap<string, Uint8Array>,
  ondoRobinhood: readonly { ticker: string; address: string }[],
  bstocksRaw: unknown,
  floors: { ondo: number; xstocks: number } = FLOORS
): BuiltLists {
  const tokens: ListedToken[] = [];
  const solana: ListedSolanaMint[] = [];
  const dropped: Record<string, number> = {};
  const drop = (key: string) => (dropped[key] = (dropped[key] ?? 0) + 1);

  // Ondo: one CSV, one token per (symbol, address); its Robinhood Chain column must equal ondo.json.
  const [csv] = verified('ondo', manifest.ondo, files);
  const [header, ...rows] = parseCsv(new TextDecoder().decode(csv)).filter((r) => r.some((c) => c !== ''));
  if (!header || header.join('\u0000') !== ONDO_HEADER.join('\u0000')) throw new Error('ondo: the CSV header changed; update ONDO_HEADER on purpose');
  atFloor('ondo', rows.length, floors.ondo);
  const ondoOnRobinhood = new Map<string, string>();
  for (const r of rows) {
    const cell = (h: (typeof ONDO_HEADER)[number]) => r[ONDO_HEADER.indexOf(h)] ?? '';
    const base = {
      issuer: 'ondo' as const,
      symbol: cell('Symbol').trim(),
      name: cell('Name').trim(),
      underlying: nonEmpty(cell('Stock Ticker')),
      underlying_isin: nonEmpty(cell('ISIN')),
      exchange: null,
      coingecko_id: nonEmpty(cell('CoinGecko API ID')),
    };
    const byAddress = new Map<string, number[]>();
    for (const [column, chainId, network] of ONDO_CHAINS) {
      const address = cell(column).trim();
      if (!address) continue;
      if (network === 'Solana') {
        if (!SOLANA_ADDRESS.test(address)) throw new Error(`ondo: ${base.symbol} has a malformed ${column}`);
        solana.push({ issuer: 'ondo', symbol: base.symbol, name: base.name, mint: address, underlying: base.underlying, exchange: null });
        continue;
      }
      if (chainId === null) {
        drop(`ondo:${network}`);
        continue;
      }
      if (!EVM.test(address)) throw new Error(`ondo: ${base.symbol} has a malformed ${column}`);
      const lower = address.toLowerCase();
      byAddress.set(lower, [...(byAddress.get(lower) ?? []), chainId]);
      if (chainId === 4663) ondoOnRobinhood.set(base.symbol, lower);
    }
    for (const [address, chain_ids] of byAddress) tokens.push({ ...base, address, chain_ids });
  }
  const expected = new Map(ondoRobinhood.map((t) => [t.ticker, t.address.toLowerCase()]));
  for (const symbol of new Set([...expected.keys(), ...ondoOnRobinhood.keys()])) {
    if (expected.get(symbol) !== ondoOnRobinhood.get(symbol)) {
      throw new Error(`ondo: ${symbol} on Robinhood Chain differs between the CSV and registry/sources/other-issuers/ondo.json`);
    }
  }

  // xStocks: pages of assets; the same EVM address is listed on every EVM network.
  let assets = 0;
  const assetIds = new Set<string>();
  for (const page of verified('xstocks', manifest.xstocks, files)) {
    const doc = JSON.parse(new TextDecoder().decode(page)) as { nodes?: Record<string, any>[] };
    if (!Array.isArray(doc.nodes)) throw new Error('xstocks: a page has no nodes');
    for (const n of doc.nodes) {
      assets++;
      for (const f of XSTOCKS_FIELDS) if (!(f in n)) throw new Error(`xstocks: ${n.symbol ?? '?'} lacks ${f}`);
      // A repeat means the paging dropped some other asset, which no count would show.
      if (assetIds.has(String(n.id))) throw new Error(`xstocks: ${n.symbol} appears twice in the copy, so another asset is missing; copy again`);
      assetIds.add(String(n.id));
      const byAddress = new Map<string, number[]>();
      for (const d of n.deployments as { network: string; address: string }[]) {
        if (d.network === 'Solana') {
          if (!SOLANA_ADDRESS.test(d.address)) throw new Error(`xstocks: ${n.symbol} has a malformed Solana address`);
          solana.push({ issuer: 'xstocks', symbol: String(n.symbol), name: String(n.name), mint: d.address, underlying: nonEmpty(n.underlyingSymbol), exchange: nonEmpty(n.underlying?.exchange?.abbreviation) });
          continue;
        }
        const chainId = XSTOCKS_CHAINS[d.network];
        if (chainId === undefined) {
          drop(`xstocks:${d.network}`);
          continue;
        }
        if (!EVM.test(d.address)) throw new Error(`xstocks: ${n.symbol} has a malformed ${d.network} address`);
        const lower = d.address.toLowerCase();
        byAddress.set(lower, [...(byAddress.get(lower) ?? []), chainId]);
      }
      for (const [address, chain_ids] of byAddress) {
        tokens.push({
          issuer: 'xstocks',
          symbol: String(n.symbol),
          name: String(n.name),
          address,
          chain_ids: chain_ids.sort((a, b) => a - b),
          underlying: nonEmpty(n.underlyingSymbol),
          underlying_isin: nonEmpty(n.underlyingIsin),
          exchange: nonEmpty(n.underlying?.exchange?.abbreviation),
          coingecko_id: null,
        });
      }
    }
  }
  atFloor('xstocks', assets, floors.xstocks);

  const b = bstocksRaw as BStocksFile;
  if (hasAddressKey(bstocksRaw)) throw new Error('bstocks: the file holds an address; only addresses the issuer publishes are used');
  if (!b || typeof b.source !== 'string' || !b.source.startsWith('https://') || typeof b.read_on !== 'string' || !Array.isArray(b.symbols)) {
    throw new Error('bstocks: needs source (https), read_on and symbols');
  }

  return {
    tokens,
    asOf: { ondo: manifest.ondo.fetched_at.slice(0, 10), xstocks: manifest.xstocks.fetched_at.slice(0, 10), bstocks: b.read_on },
    sources: { ondo: manifest.ondo.url, xstocks: manifest.xstocks.url, bstocks: b.source },
    solana,
    dropped,
    bstocks: { source: b.source, read_on: b.read_on, symbols: b.symbols.map((s) => ({ symbol: s.symbol, underlying: s.underlying })) },
  };
}

/**
 * Reads xStocks' asset pages at the first page size that sends each asset once (see XSTOCKS_PAGE_SIZES).
 * The pages are kept as sent, for the manifest's hashes. Fails, naming the repeats, when every size repeats one.
 */
export async function readXstocksPages(
  get: (page: number, size: number) => Promise<Uint8Array>,
  opts: { sizes?: readonly number[]; maxPages?: number; pause?: () => Promise<void> } = {}
): Promise<{ size: number; pages: Uint8Array[]; skipped: { size: number; repeated: string[] }[] }> {
  const { sizes = XSTOCKS_PAGE_SIZES, maxPages = 40, pause = async () => {} } = opts;
  const skipped: { size: number; repeated: string[] }[] = [];
  let requests = 0;
  for (const size of sizes) {
    const pages: Uint8Array[] = [];
    const seen = new Set<string>();
    const repeated: string[] = [];
    for (let n = 0; ; n++) {
      if (n === maxPages) throw new Error(`xstocks: more than ${maxPages} pages of ${size}`);
      if (requests++ > 0) await pause();
      const bytes = await get(n, size);
      pages.push(bytes);
      const doc = JSON.parse(new TextDecoder().decode(bytes)) as { nodes?: { id?: unknown; symbol?: unknown }[]; page?: { hasNextPage?: boolean } };
      for (const node of doc.nodes ?? []) {
        if (node.id === undefined || node.id === null) throw new Error(`xstocks: ${String(node.symbol ?? '?')} has no id`);
        const id = String(node.id);
        if (seen.has(id)) repeated.push(String(node.symbol));
        seen.add(id);
      }
      if (!doc.page?.hasNextPage) break;
    }
    if (repeated.length === 0) return { size, pages, skipped };
    skipped.push({ size, repeated });
  }
  const names = [...new Set(skipped.flatMap((s) => s.repeated))].join(', ');
  throw new Error(`xstocks: ${names} came twice at every page size (${sizes.join(', ')}), so the copy would miss assets`);
}

/** bStocks' tokens found on chain (curated/issuer-lists/bstocks-onchain.json, written by
 * scripts/control-facts.ts): not an issuer list, so they are compiled apart from the lists. */
export interface FoundOnChain { read_on: string; tokens: { address: string; symbol: string; name: string }[] }

export function checkFoundOnChain(raw: unknown): FoundOnChain {
  const f = raw as FoundOnChain;
  if (!f || typeof f.read_on !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(f.read_on) || !Array.isArray(f.tokens)) throw new Error('bstocks-onchain: needs read_on and tokens');
  for (const t of f.tokens) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(t.address) || typeof t.symbol !== 'string' || !t.symbol || typeof t.name !== 'string') throw new Error(`bstocks-onchain: bad token ${JSON.stringify(t)}`);
  }
  return { read_on: f.read_on, tokens: f.tokens.map((t) => ({ address: t.address.toLowerCase(), symbol: t.symbol, name: t.name })) };
}

export function renderIssuerListsGenTs(built: BuiltLists, found: FoundOnChain = { read_on: built.bstocks.read_on, tokens: [] }): string {
  const cols: ListColumns = { issuer: [], symbol: [], name: [], address: [], chain_ids: [], underlying: [], underlying_isin: [], exchange: [], coingecko_id: [] };
  for (const t of built.tokens) for (const k of Object.keys(cols) as (keyof ListedToken)[]) (cols[k] as unknown[]).push(t[k]);
  const sol: SolanaColumns = { issuer: [], symbol: [], name: [], mint: [], underlying: [], exchange: [] };
  for (const m of built.solana) for (const k of Object.keys(sol) as (keyof ListedSolanaMint)[]) (sol[k] as unknown[]).push(m[k]);
  return `// GENERATED by api/scripts/gen-issuer-lists.ts from curated/issuer-lists/ — DO NOT EDIT BY HAND.
// Re-run \`npm run gen\` (api/package.json) after \`npm run lists:fetch\`.
import type { BStocksSymbol } from './issuer-lists.js';

/** The day each list was copied. */
export const ISSUER_LISTS_AS_OF = ${JSON.stringify(built.asOf)};

/** Where each list is published. */
export const ISSUER_LISTS_SOURCES = ${JSON.stringify(built.sources)};

/** bStocks: symbols only (no address list is published by the issuer). */
export const BSTOCKS_SYMBOLS: BStocksSymbol[] = ${JSON.stringify(built.bstocks.symbols)};

/** bStocks' tokens found on chain, not on an issuer list (curated/issuer-lists/bstocks-onchain.json). */
export const BSTOCKS_FOUND: { address: string; symbol: string; name: string }[] = ${JSON.stringify(found.tokens)};
export const BSTOCKS_FOUND_READ_ON = ${JSON.stringify(found.read_on)};

/** ${built.tokens.length} tokens, one array per field (issuer-lists.ts parses it on first use). */
export const ISSUER_LISTS_JSON = ${JSON.stringify(JSON.stringify(cols))};

/** ${built.solana.length} Solana deployments, one array per field (issuer-lists.ts parses it on first use). */
export const SOLANA_LISTED_JSON = ${JSON.stringify(JSON.stringify(sol))};
`;
}
