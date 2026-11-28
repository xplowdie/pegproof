import { describe, it, expect } from 'vitest';
import { buildPublicSummary, PUBLIC_SUMMARY_VERSION, type PublicSummaryInputs } from '../src/core/public-summary.js';
import type { CheckName } from '../src/core/all-checks.js';

const T1 = '0xb200000000000000000000c2e324d24d7eecd1fb';
const T2 = '0xb200000000000000000000ab99cfa739e253872b';
const MINTER = '0xd1ca4dacdf3231011d175351f1f02d15c7c5664c';
const TX_UI = '0x' + 'a'.repeat(64);
const TX_CANCEL = '0x' + 'b'.repeat(64);

const results: Record<CheckName, unknown> = {
  supply: { status: 'match', minted: '1000', burned: '0', net: '1000', total_supply: '1000', diff: '0', at_block: 120 },
  mint_path: { mints: 2, with_created: 2, without_created: [] },
  allowance: { callers: [], history: [] },
  roles: { token: { holders: { MINT_ROLE: [MINTER] }, changes: [] }, supply_manager: { holders: {}, changes: [] } },
  multiplier: {
    current: '1000000000000000000',
    pending: null,
    updates: [
      { block: 110, tx_hash: TX_CANCEL, kind: 'cancelled', old: null, new: '2', effective_at: 999, announcement: null },
      { block: 100, tx_hash: TX_UI, kind: 'scheduled', old: '1', new: '2', effective_at: 999, announcement: null },
    ],
  },
  admin: [{ block: 90, tx_hash: TX_UI, event: 'Paused', args: {} }, { block: 91, tx_hash: TX_UI, event: 'Unpaused', args: {} }],
};

const token = (address: string, symbol: string, ready = true) => ({
  address,
  symbol,
  name: `${symbol} name`,
  decimals: 18,
  isin: 'US88160R1014',
  aave: 1,
  first_mint_date: '2026-10-01',
  listed_multiplier: '1',
  backfilled_to: ready ? 200 : 50,
  backfill_target: 200,
});

const checksFor = (address: string, names: readonly CheckName[] = Object.keys(results) as CheckName[]) =>
  names.map((check_name, i) => ({ address, check_name, as_of_block: 120 + i, result: JSON.stringify(results[check_name]) }));

function inputs(over: Partial<PublicSummaryInputs> = {}): PublicSummaryInputs {
  return {
    tokens: [token(T1, 'TSLAc')],
    checks: checksFor(T1),
    totalSupply: new Map([[T1, '1000']]),
    multiplierLogs: [
      { address: T1, tx_hash: TX_UI, log_index: 4, block_time: 1_790_000_100, event: 'UIMultiplierUpdated' },
      { address: T1, tx_hash: TX_CANCEL, log_index: 2, block_time: 1_790_000_200, event: 'UIMultiplierUpdateCancelled' },
    ],
    list: { last_check_day: '2026-11-09', last_ok_at: '2026-11-09T00:10:00.000Z', tokens: 48 },
    builtAt: '2026-11-09T12:00:00.000Z',
    ...over,
  };
}

describe('buildPublicSummary', () => {
  // How much each minter can mint now (allowance.ts): a state read, so it is carried for every listed
  // token, complete or not, sorted by caller; null before the token's first read.
  it('allowance_now carries each token\'s latest reads, null before the first read', () => {
    const C1 = '0x06fb2c28169d9f82d32339bc652b66558fababa8';
    const C2 = '0x80ddf07b2f63c7ec19a1b6a27a8e1ede1f32d1f8';
    const r2 = { caller: C2, available: '5', max: '10', block: 400, block_time: 1_795_870_000 };
    const r1 = { caller: C1, available: '1000', max: '1000', block: 400, block_time: 1_795_870_000 };
    // T2's history is still loading: no check results, but a state read is carried all the same.
    const s = buildPublicSummary(inputs({ tokens: [token(T1, 'TSLAc'), token(T2, 'AAPLc', false)], allowanceNow: new Map([[T1, [r2, r1]], [T2, []]]) }));
    const byAddress = new Map(s.tokens.map((t) => [t.address, t]));
    expect(byAddress.get(T1)?.allowance_now).toEqual([r1, r2]);
    expect(byAddress.get(T2)?.allowance_now).toBeNull();
    expect(buildPublicSummary(inputs()).tokens[0]!.allowance_now).toBeNull();
  });

  it('a token off the list appears only through its takes', () => {
    const OFF = '0xb2000000000000000000009b870441031d4d8a41';
    const ADMIN = '0x38467be00970af18076fd08f6b4cf38ba91572b1';
    const HOLDER = '0x3f81c5d9378eaeb5051ea0d6cace7e146daef098';
    const TX = '0x243155cd747c9ff91be2795db6b0a5e1c0030de66833836832b6a22d666c88e8';
    const s = buildPublicSummary(
      inputs({
        tokens: [token(T1, 'TSLAc'), token(OFF, 'DKNGc')],
        offList: new Set([OFF]),
        takes: [{ address: OFF, symbol: 'DKNGc', event: 'Seized', block: 52217012, block_time: 1791223371, tx_hash: TX, args: JSON.stringify({ caller: ADMIN, from: HOLDER, to: ADMIN, amount: '1290264' }) }],
      })
    );
    expect(s.tokens.map((t) => t.address)).toEqual([T1]);
    expect(s.off_list_takes).toEqual([{ address: OFF, symbol: 'DKNGc', event: 'Seized', block: 52217012, block_time: 1791223371, tx_hash: TX, from: HOLDER, amount: '1290264' }]);
    expect(s.takes).toEqual([{ address: OFF, symbol: 'DKNGc', event: 'Seized', block: 52217012, block_time: 1791223371, tx_hash: TX, from: HOLDER, amount: '1290264', listed: false }]);
    expect(JSON.stringify({ ...s, off_list_takes: [], takes: [] })).not.toContain('DKNGc');
  });

  it('no takes: an empty list', () => {
    expect(buildPublicSummary(inputs()).off_list_takes).toEqual([]);
    expect(buildPublicSummary(inputs()).takes).toEqual([]);
  });

  it('builds one token from its six checks', () => {
    const s = buildPublicSummary(inputs());
    expect(s.version).toBe(PUBLIC_SUMMARY_VERSION);
    expect(s.built_at).toBe('2026-11-09T12:00:00.000Z');
    expect(s.list).toEqual({ last_check_day: '2026-11-09', last_ok_at: '2026-11-09T00:10:00.000Z', tokens: 48 });
    const [t] = s.tokens;
    expect(t.symbol).toBe('TSLAc');
    expect(t.aave).toBe(true);
    expect(t.total_supply).toBe('1000');
    expect(t.checks_as_of_block).toBe(120);
    expect(t.supply).toEqual({ status: 'match', diff: '0', at_block: 120 });
    expect(t.mint_path).toEqual({ mints: 2, with_created: 2, without_created: [] });
    expect(t.minters).toEqual([MINTER]);
    expect(t.admin_events).toBe(2);
    expect(t.multiplier?.current).toBe('1000000000000000000');
    expect(t.multiplier?.updates.map((u) => [u.tx_hash, u.log_index, u.block_time])).toEqual([
      [TX_CANCEL, 2, 1_790_000_200],
      [TX_UI, 4, 1_790_000_100],
    ]);
  });

  it('a token without complete history is unchecked', () => {
    const s = buildPublicSummary(inputs({ tokens: [token(T1, 'TSLAc', false)] }));
    const [t] = s.tokens;
    expect(t.checks_as_of_block).toBeNull();
    expect([t.supply, t.mint_path, t.allowance, t.multiplier]).toEqual([null, null, null, null]);
    expect(t.minters).toEqual([]);
    expect(t.admin_events).toBe(0);
    expect(t.total_supply).toBe('1000');
  });

  it('a token with fewer than six check rows is unchecked', () => {
    const s = buildPublicSummary(inputs({ checks: checksFor(T1, ['supply', 'mint_path']) }));
    expect(s.tokens[0].checks_as_of_block).toBeNull();
    expect(s.tokens[0].supply).toBeNull();
  });

  it("one transaction updating two tokens: each update gets its own token's log", () => {
    const s = buildPublicSummary(
      inputs({
        tokens: [token(T1, 'TSLAc'), token(T2, 'AAPLc')],
        checks: [...checksFor(T1), ...checksFor(T2)],
        totalSupply: new Map([[T1, '1000'], [T2, '1000']]),
        multiplierLogs: [
          { address: T1, tx_hash: TX_UI, log_index: 4, block_time: 1_790_000_100, event: 'UIMultiplierUpdated' },
          { address: T1, tx_hash: TX_CANCEL, log_index: 2, block_time: 1_790_000_200, event: 'UIMultiplierUpdateCancelled' },
          { address: T2, tx_hash: TX_UI, log_index: 9, block_time: 1_790_000_100, event: 'UIMultiplierUpdated' },
          { address: T2, tx_hash: TX_CANCEL, log_index: 11, block_time: 1_790_000_200, event: 'UIMultiplierUpdateCancelled' },
        ],
      })
    );
    const byToken = new Map(s.tokens.map((t) => [t.address, t.multiplier?.updates.map((u) => [u.tx_hash, u.log_index])]));
    expect(byToken.get(T1)).toEqual([[TX_CANCEL, 2], [TX_UI, 4]]);
    expect(byToken.get(T2)).toEqual([[TX_CANCEL, 11], [TX_UI, 9]]);
  });

  it('an update with no matching log keeps null block_time', () => {
    const s = buildPublicSummary(inputs({ multiplierLogs: [] }));
    expect(s.tokens[0].multiplier?.updates.map((u) => [u.log_index, u.block_time])).toEqual([
      [null, null],
      [null, null],
    ]);
  });

  it('sorts tokens by symbol; no list check yet reads as zero tokens', () => {
    const s = buildPublicSummary(
      inputs({ tokens: [token(T1, 'TSLAc'), token(T2, 'AAPLc')], checks: [...checksFor(T1), ...checksFor(T2)], list: null })
    );
    expect(s.tokens.map((t) => t.symbol)).toEqual(['AAPLc', 'TSLAc']);
    expect(s.tokens[0].total_supply).toBeNull();
    expect(s.list).toEqual({ last_check_day: null, last_ok_at: null, tokens: 0 });
  });
});
