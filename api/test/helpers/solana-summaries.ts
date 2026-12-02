/** Two Solana summaries as the Worker writes them, for the section and route tests. */
import type { SolIssuerSummary, SolKeyRow } from '../../../solana/src/core/summary.js';

export const D = '5aMNNLQJwAEeoemTEMkv5NVjqKwvvefRYCQ5Z67HFvEq';
export const M = '7pt9tkctJPK7PPNQJ77GKg8ZffSF6QxoMiCFYHxrtaCj';
export const NINE = '9foMHsSDq7nMg4WPusSz9eY7tyxyukqborA8GyU5cUxD';
const WATCHED = ['mint', 'freeze', 'pause', 'delegate'];
export const row = (power: SolKeyRow['power'], key: string | null, tokens: number, via: string | null = null, symbols: string[] = []): SolKeyRow => ({ power, key, tokens, symbols, via, watched: key !== null && WATCHED.includes(power) });

export const XSTOCKS: SolIssuerSummary = {
  version: 2, issuer: 'xstocks', list_date: '2026-11-26', read_at: '2026-12-01T18:00:00.000Z', slot: 476000000, tokens: 1520, by_program: { 'token-2022': 1520 }, missing: [],
  keys: [row('mint', M, 1520, 'direct'), row('freeze', 'JDq14BWvqCRFNu1krb12bcRpbGtJZ1FLEakMw6FdxJNs', 1520, 'squads'), row('pause', 'JDq14BWvqCRFNu1krb12bcRpbGtJZ1FLEakMw6FdxJNs', 1520, 'squads'), row('delegate', D, 1520), row('multiplier', 'S7vYFFWH6BjJyEsdrPQpqpYTqLTrPRK6KW3VwsJuRaS', 1520), row('transfer_hook', D, 1520), row('metadata', D, 1520)],
  paused: [], with_supply: 1500, hook_programs: [], multiplier_changes_24h: 3, backlog: [], notable: [], use_groups_total: 1, changes_total: 0, use_groups: [{ key: M, kind: 'mint', from_owner: null, count: 11, newest: 1_795_000_000, newest_signature: 'SigMint', listed: true }],
  created_off_list: [], changes: [], sources: { checked_at: '2026-12-01T18:05:00.000Z', disagree: [] },
};

export const ONDO: SolIssuerSummary = {
  ...XSTOCKS, issuer: 'ondo', tokens: 484, by_program: { 'token-2022': 484 },
  keys: [row('mint', NINE, 475, 'program:XzTT4XB8m7sLD2xi6snefSasaswsKCxx5Tifjondogm'), row('mint', 'APvFN35cdJDJjVAHQGWi8ujanTBBzpqK433wr7hz8BER', 9), row('delegate', NINE, 1, null, ['USDon']), row('delegate', null, 483)],
  use_groups_total: 1,
  use_groups: [{ key: NINE, kind: 'burn_from_other', from_owner: 'CKW8xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', count: 250, newest: 1_795_000_000, newest_signature: 'SigBurn', listed: true }],
};

