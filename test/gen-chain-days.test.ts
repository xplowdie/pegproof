import { describe, it, expect } from 'vitest';
import { utcDays, firstBlockAtOrAfter, chainDaysSql, withRetry, isChallenge, isTransient, paceMs, parseArgs } from '../collector/scripts/gen-chain-days.js';

describe('utcDays', () => {
  it('lists every UTC day inclusive, across a month end', () => {
    expect(utcDays('2026-06-29', '2026-07-02')).toEqual(['2026-06-29', '2026-06-30', '2026-07-01', '2026-07-02']);
  });
  it('rejects a malformed or reversed range', () => {
    expect(() => utcDays('2026-7-1', '2026-07-02')).toThrow();
    expect(() => utcDays('2026-07-03', '2026-07-02')).toThrow();
  });
});

describe('firstBlockAtOrAfter', () => {
  // ten blocks per second, starting at t = 1000
  const ts = async (n: bigint) => 1000 + Number(n / 10n);

  it('finds the first block at or after the target time', async () => {
    expect(await firstBlockAtOrAfter(1005, 0n, 1000n, ts)).toBe(50n);
    expect(await firstBlockAtOrAfter(1000, 0n, 1000n, ts)).toBe(0n);
  });

  it('rounds up when the target is one second past a block timestamp', async () => {
    expect(await firstBlockAtOrAfter(1006, 0n, 1000n, ts)).toBe(60n);
  });

  it('returns hi when every block in range is before the target', async () => {
    const hi = 1000n;
    const block = await firstBlockAtOrAfter(5000, 0n, hi, ts);
    expect(block).toBe(hi);
    // the caller's head check (timestamp of head < target) is what rejects this day
    expect(await ts(hi)).toBeLessThan(5000);
  });

  it('returns lo when lo equals hi, without reading any block', async () => {
    let calls = 0;
    expect(await firstBlockAtOrAfter(1005, 7n, 7n, async (n) => (calls++, ts(n)))).toBe(7n);
    expect(calls).toBe(0);
  });

  it('reads a logarithmic number of blocks', async () => {
    let calls = 0;
    await firstBlockAtOrAfter(1050, 0n, 1_000_000n, async (n) => {
      calls++;
      return ts(n);
    });
    expect(calls).toBeLessThanOrEqual(21);
  });
});

describe('chainDaysSql', () => {
  it('writes one INSERT OR REPLACE per day', () => {
    expect(chainDaysSql([{ day: '2026-07-01', block: 108000n }])).toBe(
      "INSERT OR REPLACE INTO chain_days (day, block) VALUES ('2026-07-01', 108000);\n"
    );
  });
});

describe('withRetry', () => {
  const noSleep = async () => {};
  it('retries a transient failure and then succeeds', async () => {
    let n = 0;
    const waits: number[] = [];
    const v = await withRetry(
      async () => {
        if (++n < 3) throw Object.assign(new Error('HTTP request failed'), { status: 503 });
        return 'ok';
      },
      { extraAttempts: 2, backoffMs: 10_000, sleep: async (ms) => void waits.push(ms) }
    );
    expect(v).toBe('ok');
    expect(n).toBe(3);
    expect(waits).toEqual([10_000, 10_000]);
  });
  it('gives up after the extra attempts are used', async () => {
    let n = 0;
    await expect(withRetry(async () => { n++; throw Object.assign(new Error('x'), { status: 429 }); }, { extraAttempts: 2, backoffMs: 1, sleep: noSleep })).rejects.toThrow();
    expect(n).toBe(3);
  });
  it('aborts at once on a 403 or a Cloudflare challenge', async () => {
    for (const err of [Object.assign(new Error('HTTP request failed'), { status: 403 }), new Error('<title>Just a moment...</title>')]) {
      let n = 0;
      await expect(withRetry(async () => { n++; throw err; }, { extraAttempts: 2, backoffMs: 1, sleep: noSleep })).rejects.toBe(err);
      expect(n).toBe(1);
      expect(isChallenge(err)).toBe(true);
      expect(isTransient(err)).toBe(false);
    }
  });
  it('treats timeouts and dropped connections as transient, other errors as final', () => {
    expect(isTransient(Object.assign(new Error('t'), { name: 'TimeoutError' }))).toBe(true);
    expect(isTransient(new TypeError('fetch failed'))).toBe(true);
    expect(isTransient(new Error('execution reverted'))).toBe(false);
  });
});

describe('CLI inputs', () => {
  it('--from-day selects the days to compute, so a rerun resumes from the last completed day', () => {
    const { fromDay, toDay } = parseArgs(['--from-day', '2026-07-03', '--to-day', '2026-07-05', '--out', 'x.sql']);
    expect(utcDays(fromDay!, toDay!)).toEqual(['2026-07-03', '2026-07-04', '2026-07-05']);
  });
  it('an empty RH_PACE_MS means the 1000 ms default', () => {
    expect(paceMs(undefined)).toBe(1000);
    expect(paceMs('')).toBe(1000);
    expect(paceMs('400')).toBe(400);
    expect(() => paceMs('abc')).toThrow();
  });
});
