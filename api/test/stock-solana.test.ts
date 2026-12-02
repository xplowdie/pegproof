import { describe, it, expect } from 'vitest';
import { renderStockSolana } from '../src/render/stock-solana.js';
import type { ListedSolanaMint } from '../src/issuer-lists.js';
import type { KeyUse, MintPowers } from '../../solana/src/core/types.js';

const MINT = 'XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB';
const KEY = '5aMNNLQJwAEeoemTEMkv5NVjqKwvvefRYCQ5Z67HFvEq';
const OWNER = 'CKW8zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz';
const listed: ListedSolanaMint = { issuer: 'xstocks', symbol: 'TSLAx', name: 'Tesla xStock', mint: MINT, underlying: 'TSLA', exchange: 'NASDAQ' };
const state = { mint: MINT, program: 'token-2022', decimals: 8, mint_authority: KEY, permanent_delegate: KEY, paused: true } as unknown as MintPowers;
const use = (over: Partial<KeyUse>): KeyUse => ({ signature: 'Sig1', slot: 1, block_time: 1_796_000_000, key: KEY, kind: 'mint', mint: MINT, listed: true, amount: null, from: null, from_owner: null, to: null, new_authority: null, detail: null, via: 'direct', failed: false, ...over });
const view = (newest_use: KeyUse | null) => ({ read_at: '2026-12-02T12:00:00.000Z', via: { [KEY]: 'direct' }, mints: [{ mint: MINT, state, supply: '100000000', multiplier_now: '1.0', newest_use }] });

describe('renderStockSolana', () => {
  it("a take from another holder names that holder's owner; a creation reads as one; paused is said", () => {
    const burn = renderStockSolana({ mints: [listed], view: view(use({ kind: 'burn_from_other', amount: '250000000', from_owner: OWNER })) });
    expect(burn).toContain(`burned from accounts of <code title="${OWNER}">CKW8…zzzz</code> 2.5 TSLAx`);
    expect(burn).toContain('(paused now)');
    expect(burn).toContain('Supply as read: 1 TSLAx');
    expect(renderStockSolana({ mints: [listed], view: view(use({ kind: 'create_mint' })) })).toContain('created this token');
    expect(renderStockSolana({ mints: [listed], view: view(null) })).toContain('none seen since the keys were first watched');
  });

  it('a small use keeps every digit: 3,313,870 raw at 8 decimals is never shown as minted 0', () => {
    const small = renderStockSolana({ mints: [listed], view: view(use({ kind: 'mint', amount: '3313870' })) });
    expect(small).toContain(' minted 0.0331387 TSLAx');
  });

  it('one list says list; a failed read and a mint not read yet keep the mint and say so', () => {
    expect(renderStockSolana({ mints: [listed], view: view(null) })).toContain('From xStocks&#39; published list, copied');
    const failed = renderStockSolana({ mints: [listed], view: null });
    expect(failed).toContain('The Solana reading is not available right now.');
    expect(failed).toContain(MINT);
    expect(failed).not.toContain('last read');
    expect(renderStockSolana({ mints: [listed], view: { read_at: null, via: {}, mints: [{ mint: MINT, state: null, supply: null, multiplier_now: null, newest_use: null }] } })).toContain('Not read yet.');
  });
});
