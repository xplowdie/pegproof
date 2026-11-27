/**
 * /compare's data: every stock any issuer lists, one cell per issuer that lists it (its symbol, the
 * chains and every address), the overlaps between the issuers' lists, and the same rows as CSV.
 * Pure: the lists are compiled in; Coinbase's list joins only when the B20 switch gave a summary.
 */
import { stockKey } from '../../registry/src/stock-key.js';
import type { B20View } from './b20-read.js';
import { ISSUER_LISTS_AS_OF } from './issuer-lists.gen.js';
import { BASE_CHAIN_ID } from './pills/coinbase.js';
import { toCsv } from './render/csv.js';
import { CHAIN_NAMES } from './render/token-page.js';
import type { Stock } from './stocks.js';

export type ListIssuer = 'robinhood' | 'ondo' | 'xstocks' | 'coinbase';
export interface ListsColumn { issuer: ListIssuer; name: string; count: number; source: string }
export interface ListsCell { symbol: string; chain_ids: number[]; addresses: string[] }
/** `linked` is false for a stock only Coinbase lists: no stock page exists for it, so nothing links to one. */
export interface ListsRow { key: string; ticker: string; name: string; isin: string | null; linked: boolean; cells: Partial<Record<ListIssuer, ListsCell>> }
export interface Overlap { id: string; label: string; count: number; issuers: ListIssuer[]; mode: 'any' | 'every' | 'both' | 'only' }
export interface ListsTable { total: number; columns: ListsColumn[]; rows: ListsRow[]; overlaps: Overlap[]; withoutList: string[] }

const NAMES: Record<ListIssuer, string> = { robinhood: 'Robinhood', ondo: 'Ondo', xstocks: 'xStocks', coinbase: 'Coinbase' };
const LISTS: readonly ListIssuer[] = ['robinhood', 'ondo', 'xstocks'];
const ALL_WORDS: Record<number, string> = { 2: 'two', 3: 'three', 4: 'four' };

function addToCell(row: ListsRow, issuer: ListIssuer, symbol: string, chainIds: number[], address: string): void {
  const cell = (row.cells[issuer] ??= { symbol, chain_ids: [], addresses: [] });
  cell.chain_ids = [...new Set([...cell.chain_ids, ...chainIds])].sort((x, y) => x - y);
  cell.addresses.push(address.toLowerCase());
}

export function listsTable(index: ReadonlyMap<string, Stock>, b20: B20View | null): ListsTable {
  const summary = b20?.summary ?? null;
  const shown: ListIssuer[] = summary ? [...LISTS, 'coinbase'] : [...LISTS];
  const byKey = new Map<string, ListsRow>();
  for (const s of index.values()) {
    if (s.key === '') continue;
    const row: ListsRow = { key: s.key, ticker: s.ticker, name: s.name, isin: s.isin, linked: true, cells: {} };
    for (const t of s.tokens) {
      if (!t.address || !(shown as string[]).includes(t.issuer)) continue;
      addToCell(row, t.issuer as ListIssuer, t.symbol, t.chain_ids, t.address);
    }
    if (Object.keys(row.cells).length > 0) byKey.set(s.key, row);
  }
  for (const t of summary?.tokens ?? []) {
    const key = stockKey(t.symbol.replace(/c$/, ''));
    if (key === '') continue;
    let row = byKey.get(key);
    if (!row) byKey.set(key, (row = { key, ticker: key, name: t.name ?? t.symbol, isin: t.isin ?? null, linked: index.has(key), cells: {} }));
    addToCell(row, 'coinbase', t.symbol, [BASE_CHAIN_ID], t.address);
  }
  const rows = [...byKey.values()].sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));

  const lists = ISSUER_LISTS_AS_OF as Record<string, string>;
  const source = (i: ListIssuer): string =>
    i === 'robinhood' ? 'own registry, checked every 10 min' : i === 'coinbase' ? `list read ${summary?.list.last_check_day ?? 'not yet'}` : `list copied ${lists[i]}`;
  const columns = shown.map((issuer) => ({ issuer, name: NAMES[issuer], count: rows.filter((r) => r.cells[issuer]).length, source: source(issuer) }));

  const has = (r: ListsRow, i: ListIssuer) => r.cells[i] !== undefined;
  const count = (f: (r: ListsRow) => boolean) => rows.filter(f).length;
  const pairs: Overlap[] = [];
  for (let x = 0; x < shown.length; x++)
    for (let y = x + 1; y < shown.length; y++) {
      const [p, q] = [shown[x]!, shown[y]!];
      pairs.push({ id: `both:${p}+${q}`, label: `${NAMES[p]} & ${NAMES[q]}`, count: count((r) => has(r, p) && has(r, q)), issuers: [p, q], mode: 'both' });
    }
  const overlaps: Overlap[] = [
    { id: 'all', label: 'All', count: rows.length, issuers: [...shown], mode: 'any' },
    { id: 'every', label: `On all ${ALL_WORDS[shown.length] ?? shown.length}`, count: count((r) => shown.every((i) => has(r, i))), issuers: [...shown], mode: 'every' },
    ...pairs,
    ...shown.map((i): Overlap => ({ id: `only:${i}`, label: `Only ${NAMES[i]}`, count: count((r) => has(r, i) && shown.every((j) => j === i || !has(r, j))), issuers: [i], mode: 'only' })),
  ];
  return { total: rows.length, columns, rows, overlaps, withoutList: ['bStocks'] };
}

export function listsCsv(t: ListsTable): string {
  const issuers = t.columns.map((c) => c.issuer);
  const header = ['ticker', 'name', 'isin', ...issuers.flatMap((i) => [`${i}_symbol`, `${i}_chains`, `${i}_addresses`])];
  const rows = t.rows.map((r) => [
    r.ticker,
    r.name,
    r.isin ?? '',
    ...issuers.flatMap((i) => {
      const c = r.cells[i];
      return c ? [c.symbol, c.chain_ids.map((id) => CHAIN_NAMES[id] ?? `chain ${id}`).join(';'), c.addresses.join(';')] : ['', '', ''];
    }),
  ]);
  // toCsv quotes per RFC 4180 and keeps a name an issuer wrote as "=..." from running as a formula.
  return toCsv([header, ...rows]);
}
