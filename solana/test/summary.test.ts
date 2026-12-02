import { buildIssuerSummary, SOL_SUMMARY_VERSION, type StoredChange } from '../src/core/summary.js';
import { parseMint } from '../src/core/mint.js';
import type { KeyUse, ListedMint, MintPowers, RawAccount } from '../src/core/types.js';
import chunk from './fixtures/mints-chunk.json' with { type: 'json' };
import aaplon from './fixtures/mint-aaplon.json' with { type: 'json' };

const D = '5aMNNLQJwAEeoemTEMkv5NVjqKwvvefRYCQ5Z67HFvEq';
const M = '7pt9tkctJPK7PPNQJ77GKg8ZffSF6QxoMiCFYHxrtaCj';
const NINE = '9foMHsSDq7nMg4WPusSz9eY7tyxyukqborA8GyU5cUxD';
const meta = { listDate: '2026-11-26', readAt: '2026-12-01T18:00:00Z', slot: 476000000 };
const recent = (over: Partial<Parameters<typeof buildIssuerSummary>[3]> = {}) => ({ uses24h: [], lastVia: {}, createdOffList: [], notable: [], changes: [], changesTotal: 0, multiplierChanges24h: 0, backlog: [], sources: { checked_at: null, disagree: [] }, ...over });

function xstocks(): { listed: ListedMint[]; states: MintPowers[] } {
  const accounts = (chunk as { value: RawAccount[] }).value;
  const states = accounts.map((a: any) => parseMint(a.data.parsed.info.extensions.find((e: any) => e.extension === 'tokenMetadata').state.mint, a));
  return { listed: states.map((s) => ({ issuer: 'xstocks', symbol: s.symbol!, mint: s.mint })), states };
}

function ondo(): { listed: ListedMint[]; states: MintPowers[] } {
  const a = parseMint('AAPLonMint', structuredClone((aaplon as { value: RawAccount }).value));
  const usd = { ...a, mint: 'USDonMint', symbol: 'USDon', permanent_delegate: NINE };
  return { listed: [{ issuer: 'ondo', symbol: 'AAPLon', mint: 'AAPLonMint' }, { issuer: 'ondo', symbol: 'USDon', mint: 'USDonMint' }], states: [a, usd] };
}

const use = (over: Partial<KeyUse>): KeyUse => ({ signature: 's', slot: 1, block_time: 100, key: NINE, kind: 'burn_from_other', mint: 'USDonMint', listed: true, amount: '1', from: 'acct', from_owner: 'CKW8', to: null, new_authority: null, detail: null, via: 'program:XzTT', failed: false, ...over });

describe('buildIssuerSummary', () => {
  it('xStocks fixtures give one key row per power, delegate 5aMN on 100 tokens', () => {
    const { listed, states } = xstocks();
    const s = buildIssuerSummary('xstocks', listed, states, recent({ lastVia: { [M]: 'direct' } }), meta);
    expect(SOL_SUMMARY_VERSION).toBe(2);
    expect(s).toMatchObject({ version: SOL_SUMMARY_VERSION, issuer: 'xstocks', tokens: 100, by_program: { 'token-2022': 100 }, missing: [], paused: [], hook_programs: [], list_date: '2026-11-26', slot: 476000000 });
    expect(s.keys.filter((k) => k.power === 'delegate')).toEqual([{ power: 'delegate', key: D, tokens: 100, symbols: [], via: null, watched: true }]);
    // The multiplier key holds no watched power: its uses are not read, which is not the same as idle.
    expect(s.keys.find((k) => k.power === 'multiplier')).toMatchObject({ key: 'S7vYFFWH6BjJyEsdrPQpqpYTqLTrPRK6KW3VwsJuRaS', watched: false });
    expect(s.keys.find((k) => k.power === 'mint')).toMatchObject({ key: M, tokens: 100, via: 'direct' });
    expect(s.with_supply).toBeGreaterThan(0);
  });

  it('Ondo fixtures give delegate rows: 9foM on 1 (USDon) and none on the other', () => {
    const { listed, states } = ondo();
    const rows = buildIssuerSummary('ondo', listed, states, recent(), meta).keys.filter((k) => k.power === 'delegate');
    expect(rows).toEqual([
      { power: 'delegate', key: NINE, tokens: 1, symbols: ['USDon'], via: null, watched: true },
      { power: 'delegate', key: null, tokens: 1, symbols: ['AAPLon'], via: null, watched: false },
    ]);
  });

  it('a power with two keys gives two rows, most tokens first', () => {
    const { listed, states } = xstocks();
    states[0] = { ...states[0], freeze_authority: 'Other' };
    const rows = buildIssuerSummary('xstocks', listed, states, recent(), meta).keys.filter((k) => k.power === 'freeze');
    expect(rows.map((r) => [r.key, r.tokens])).toEqual([['JDq14BWvqCRFNu1krb12bcRpbGtJZ1FLEakMw6FdxJNs', 99], ['Other', 1]]);
    expect(rows[1].symbols).toEqual([listed[0].symbol]);
  });

  it('a missing mint is in missing and counted in by_program, not in key rows', () => {
    const { listed, states } = xstocks();
    states[0] = parseMint(states[0].mint, null);
    const s = buildIssuerSummary('xstocks', listed, states, recent(), meta);
    expect(s.missing).toEqual([listed[0].symbol]);
    expect(s.by_program).toEqual({ 'token-2022': 99, missing: 1 });
    expect(s.keys.find((k) => k.power === 'mint')!.tokens).toBe(99);
  });

  it('a listed mint never read yet counts as unread', () => {
    const { listed, states } = xstocks();
    expect(buildIssuerSummary('xstocks', listed, states.slice(1), recent(), meta).by_program).toEqual({ 'token-2022': 99, unread: 1 });
  });

  it('paused lists symbols', () => {
    const { listed, states } = xstocks();
    states[3] = { ...states[3], paused: true };
    expect(buildIssuerSummary('xstocks', listed, states, recent(), meta).paused).toEqual([listed[3].symbol]);
  });

  it('use_groups: 250 burns from one owner become one group with count 250 and the newest time', () => {
    const { listed, states } = ondo();
    const uses = Array.from({ length: 250 }, (_, i) => use({ signature: `s${i}`, block_time: 1000 + i }));
    const g = buildIssuerSummary('ondo', listed, states, recent({ uses24h: uses }), meta).use_groups;
    expect(g).toEqual([{ key: NINE, kind: 'burn_from_other', from_owner: 'CKW8', count: 250, newest: 1249, newest_signature: 's249', listed: true }]);
  });

  it('carries the keys still waiting to be read', () => {
    const { listed, states } = ondo();
    expect(buildIssuerSummary('ondo', listed, states, recent({ backlog: [{ key: NINE, waiting: 120 }] }), meta).backlog).toEqual([{ key: NINE, waiting: 120 }]);
  });

  it('carries the newest freezes, pauses and key changes of any date, with the token symbol', () => {
    const { listed, states } = ondo();
    const old = { ...use({ kind: 'pause', block_time: 1_777_000_000, signature: 'pause-april', mint: 'USDonMint' }), count: 1 };
    expect(buildIssuerSummary('ondo', listed, states, recent({ notable: [old] }), meta).notable).toEqual([{ ...old, symbol: 'USDon' }]);
  });

  it('failed uses and creations are not in groups', () => {
    const { listed, states } = ondo();
    const g = buildIssuerSummary('ondo', listed, states, recent({ uses24h: [use({ failed: true }), use({ kind: 'create_mint' })] }), meta).use_groups;
    expect(g).toEqual([]);
  });

  it('groups newest first, at most 20', () => {
    const { listed, states } = ondo();
    const uses = Array.from({ length: 25 }, (_, i) => use({ from_owner: `owner${i}`, block_time: i }));
    const g = buildIssuerSummary('ondo', listed, states, recent({ uses24h: uses }), meta).use_groups;
    expect(g).toHaveLength(20);
    expect(g[0].from_owner).toBe('owner24');
    expect(buildIssuerSummary('ondo', listed, states, recent({ uses24h: uses }), meta).use_groups_total).toBe(25);
  });

  it('changes newest first, at most 20', () => {
    const { listed, states } = ondo();
    const changes: StoredChange[] = Array.from({ length: 25 }, (_, i) => ({ mint: 'USDonMint', kind: 'power', field: 'paused', old: 'false', new: 'true', symbol: 'USDon', slot: i, seen_at: `2026-12-01T00:00:${String(i).padStart(2, '0')}Z` }));
    const c = buildIssuerSummary('ondo', listed, states, recent({ changes }), meta).changes;
    expect(c).toHaveLength(20);
    expect(c[0].slot).toBe(24);
    expect(buildIssuerSummary('ondo', listed, states, recent({ changes, changesTotal: 25 }), meta).changes_total).toBe(25);
  });
});
