import type { RegistryRecord } from './types.js';

const PLAIN_NUMERAL = /^-?\d+(\.\d+)?$/;

/**
 * One CSV cell, shared by registry/scripts/export-csv.ts and api/scripts/registry-build.ts. Same
 * rule as the runtime writer api/src/render/csv.ts `cell`: a text cell a spreadsheet would read as
 * a formula (leading = + - @ TAB CR) gets a leading apostrophe; plain numerals stay exact.
 */
export function csvCell(text: string): string {
  let s = text;
  if (/^[=+\-@\t\r]/.test(s) && !PLAIN_NUMERAL.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const CHAIN_CSV_COLUMNS = ['ticker', 'name', 'issuer', 'chain_id', 'address', 'decimals', 'emission_mechanism',
  'treasury_addresses', 'verification', 'status', 'first_seen'] as const;

/** registry/data/robinhood-chain.csv from robinhood-chain.json records. */
export function registryChainCsv(records: readonly RegistryRecord[]): string {
  const cell = (v: unknown) => csvCell(Array.isArray(v) ? v.join('|') : String(v ?? ''));
  return [CHAIN_CSV_COLUMNS.join(','), ...records.map((r) => CHAIN_CSV_COLUMNS.map((c) => cell(r[c])).join(','))].join('\n') + '\n';
}
