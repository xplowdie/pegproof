import { describe, expect, it } from 'vitest';
import {
  CSV_HEADER,
  INITIALIZE_TOPIC,
  csvRow,
  deepestPool,
  mergePools,
  parseFromBlock,
  parseRpcReply,
  retryOnce,
  formatWad,
  impliedMultiplier,
  issuerPairs,
  poolFromInitialize,
  poolRatio,
  renderLatest,
  type Pair,
  type PoolRecord,
} from '../scripts/parity-watch.js';

const ONDO_NVDA = '0xf1b95ae4e7700b962714702ea53784dc8492a856';
const RH_NVDA = '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec';
const PAIR: Pair = { issuer: 'ondo', issuerTicker: 'NVDAon', rhTicker: 'NVDA', issuerAddress: ONDO_NVDA, rhAddress: RH_NVDA };
const POOL_ID = '0x4c71fa93d5a448afc030cfec54e1779ed1d2498c905569ee817eb5cadcbdc6fb';
const HOOK = '0xd061f665d1c4816787fceaa168fa66c59d3abcc0';
const word = (hex: string) => hex.replace(/^0x/, '').padStart(64, '0');

/** The Initialize log of the real NVDAon/NVDA pool (block 98425782): currency0 is Robinhood's NVDA,
 * the lower address; fee 0x800000 is the dynamic-fee flag, tickSpacing 1, the pair's hook. */
const NVDA_INIT = {
  topics: [INITIALIZE_TOPIC, POOL_ID, `0x${word(RH_NVDA)}`, `0x${word(ONDO_NVDA)}`],
  data: `0x${word('800000')}${word('1')}${word(HOOK)}${word('1000000000000000000000000')}${word('0')}`,
  blockNumber: '0x5dddbb6',
};

describe('issuerPairs', () => {
  it('pairs an issuer token with the registry token of its underlying, and drops one Robinhood does not tokenise', () => {
    const pairs = issuerPairs(
      [
        { issuer: 'ondo', ticker: 'NVDAon', underlying: 'NVDA', address: ONDO_NVDA.toUpperCase().replace('0X', '0x') },
        { issuer: 'ondo', ticker: 'HOODon', underlying: 'HOOD', address: '0x43cac729218c62210d71d66b7f0ec93990d8d8cc' },
      ],
      [{ ticker: 'NVDA', address: RH_NVDA }],
    );
    expect(pairs).toEqual([PAIR]);
  });
});

describe('poolFromInitialize', () => {
  it('reads the pool id, both currencies, fee, tick spacing, hook and block of a pair\'s pool', () => {
    expect(poolFromInitialize(NVDA_INIT, [PAIR])).toEqual({
      pair: 'NVDAon/NVDA', pool: POOL_ID, currency0: RH_NVDA, currency1: ONDO_NVDA,
      fee: 0x800000, tickSpacing: 1, hooks: HOOK, block: 98425782,
    });
  });

  it('decodes a negative tick spacing, and ignores another event or a pool between other tokens', () => {
    const neg = { ...NVDA_INIT, data: `0x${word('bb8')}${'f'.repeat(64)}${word(HOOK)}${word('1')}${word('0')}` };
    expect(poolFromInitialize(neg, [PAIR])?.tickSpacing).toBe(-1);
    expect(poolFromInitialize({ ...NVDA_INIT, topics: [`0x${'0'.repeat(64)}`, ...NVDA_INIT.topics.slice(1)] }, [PAIR])).toBeNull();
    const other = { ...NVDA_INIT, topics: [INITIALIZE_TOPIC, POOL_ID, `0x${word(RH_NVDA)}`, `0x${word('0x5fc5360d0400a0fd4f2af552add042d716f1d168')}`] };
    expect(poolFromInitialize(other, [PAIR])).toBeNull();
  });
});

describe('poolRatio', () => {
  it('is currency1 per currency0, inverted when the issuer token is currency1', () => {
    const q96 = 2n ** 96n;
    // price 1.0009402 (currency1 per currency0) -> sqrt price scaled by 2^96
    const sqrt = BigInt(Math.round(Math.sqrt(1.0009402) * 2 ** 48)) * 2n ** 48n;
    expect(poolRatio(sqrt, true)).toBeCloseTo(1.0009402, 9);
    expect(poolRatio(sqrt, false)).toBeCloseTo(1 / 1.0009402, 9);
    expect(poolRatio(q96, true)).toBe(1);
  });
});

describe('multipliers', () => {
  it('formats an 18-decimal uint256 exactly, including values below one', () => {
    expect(formatWad(1000566080061092436n)).toBe('1.000566080061092436');
    expect(formatWad(10n ** 18n)).toBe('1.000000000000000000');
    expect(formatWad(5n)).toBe('0.000000000000000005');
  });

  it('implied issuer multiplier is ratio x Robinhood multiplier, empty when either is missing', () => {
    expect(impliedMultiplier(1.0009402, '1.000775159164630595')).toBe('1.001716');
    expect(impliedMultiplier(undefined, '1.0')).toBe('');
    expect(impliedMultiplier(1.0, null)).toBe('');
  });
});

describe('csv and report', () => {
  const pool: PoolRecord = { pair: 'NVDAon/NVDA', pool: POOL_ID, currency0: RH_NVDA, currency1: ONDO_NVDA, fee: 0x800000, tickSpacing: 1, hooks: HOOK, block: 98425782 };

  it('writes one row per pair with as many cells as the header, empty cells when there is no pool', () => {
    const cols = CSV_HEADER.trim().split(',').length;
    const priced = csvRow({
      ts: '2026-10-29T12:00:00Z', block: 100911800, pair: PAIR, pool, chainMultiplier: '1.000775159164630595',
      listed: { currentMultiplier: '1.000775159164630595', pendingMultiplier: '' },
      state: { ratio: 1.0009402, lpFee: 0, liquidity: 79930000000000000000000n },
    });
    expect(priced.trim().split(',')).toHaveLength(cols);
    expect(priced).toBe(
      `2026-10-29T12:00:00Z,100911800,NVDAon/NVDA,ondo,${ONDO_NVDA},${RH_NVDA},${POOL_ID},${HOOK},1.00094020,0,79930000000000000000000,` +
        '1.000775159164630595,1.000775159164630595,,1.001716\n',
    );
    const unpriced = csvRow({ ts: 't', block: 1, pair: PAIR, pool: null, state: null, chainMultiplier: null, listed: null });
    expect(unpriced.trim().split(',')).toHaveLength(cols);
  });

  it('the report shows a pending Robinhood multiplier, a pair without a pool and a failed pool read', () => {
    const md = renderLatest([
      { ts: 't', block: 1, pair: PAIR, pool: null, state: null, chainMultiplier: '1.0', listed: { currentMultiplier: '1.0', pendingMultiplier: '1.0042' } },
      { ts: 't', block: 1, pair: PAIR, pool, state: null, chainMultiplier: null, listed: null },
    ]);
    expect(md).toContain('| NVDAon/NVDA | no pool | 1.0 | 1.0042 | - |');
    expect(md).toContain('| NVDAon/NVDA | read failed | read failed | - | - |');
  });
});

const pool = (id: string, block: number): PoolRecord => ({ pair: 'NVDAon/NVDA', pool: id, currency0: RH_NVDA, currency1: ONDO_NVDA, fee: 0, tickSpacing: 1, hooks: HOOK, block });

describe('parseFromBlock', () => {
  it('accepts a positive integer and refuses missing, non-numeric, zero, signed, fractional and unsafe values', () => {
    expect(parseFromBlock('98000000')).toBe(98000000);
    for (const bad of [undefined, '', 'abc', '--out', '0', '-5', '1.5', '1e6', ' 7', '99999999999999999999']) {
      expect(() => parseFromBlock(bad)).toThrow(/--discover/);
    }
  });
});

describe('mergePools', () => {
  it('keeps what is there, adds new pools once, widens from_block and moves to_block to the head', () => {
    const old = { from_block: 100, to_block: 500, pools: [pool('0xa', 120), pool('0xb', 300)] };
    const merged = mergePools(old, [pool('0xb', 300), pool('0xc', 450)], 200, 900);
    expect(merged.pools.map((p) => p.pool)).toEqual(['0xa', '0xb', '0xc']);
    expect(merged).toMatchObject({ from_block: 100, to_block: 900 });
    expect(mergePools(old, [], 50, 900).from_block).toBe(50);
  });

  it('starts from the scan range when there is no file, and an empty scan keeps the old pools', () => {
    expect(mergePools(null, [pool('0xa', 5)], 3, 9)).toMatchObject({ from_block: 3, to_block: 9 });
    expect(mergePools({ from_block: 1, to_block: 2, pools: [pool('0xa', 1)] }, [], 5, 9).pools).toHaveLength(1);
  });
});

describe('deepestPool', () => {
  it('takes the largest liquidity, not the earliest pool; ties go to the earliest block; unread ranks last', () => {
    const dust = { pool: pool('0xdust', 10), liquidity: 5n };
    const deep = { pool: pool('0xdeep', 99), liquidity: 10n ** 21n };
    expect(deepestPool([dust, deep])?.pool.pool).toBe('0xdeep');
    expect(deepestPool([{ pool: pool('0xlate', 50), liquidity: 7n }, { pool: pool('0xearly', 20), liquidity: 7n }])?.pool.pool).toBe('0xearly');
    expect(deepestPool([{ pool: pool('0xunread', 1), liquidity: null }, dust])?.pool.pool).toBe('0xdust');
    expect(deepestPool([{ pool: pool('0xu1', 8), liquidity: null }, { pool: pool('0xu2', 3), liquidity: null }])?.pool.pool).toBe('0xu2');
    expect(deepestPool([])).toBeUndefined();
  });
});

describe('parseRpcReply and retryOnce', () => {
  it('parses JSON from a 2xx reply and names a challenge page or error status', () => {
    expect(parseRpcReply(200, '{"result":"0x1"}')).toEqual({ result: '0x1' });
    expect(() => parseRpcReply(200, '<html>Just a moment...</html>')).toThrow(/not JSON/);
    expect(() => parseRpcReply(403, '<html>Attention Required</html>')).toThrow(/HTTP 403/);
  });

  it('retries once after a failure and gives up after the second', async () => {
    let calls = 0;
    expect(await retryOnce(async () => { if (++calls === 1) throw new Error('boom'); return 'ok'; }, 0)).toBe('ok');
    expect(calls).toBe(2);
    let n = 0;
    await expect(retryOnce(async () => { n++; throw new Error(`fail ${n}`); }, 0)).rejects.toThrow('fail 2');
    expect(n).toBe(2);
  });
});
