import { describe, it, expect } from 'vitest';
import {
  routeLogsByAddress,
  buildBatchQueries,
  isChallengeResponse,
  isRangeError,
  type RawLog,
} from '../collector/scripts/backfill-token-history.js';

const A = '0x' + 'a'.repeat(40);
const B = '0x' + 'b'.repeat(40);
const C = '0x' + 'c'.repeat(40);

function log(address: string, n: number): RawLog {
  return { address, blockHash: '0x1', blockNumber: '0x1', data: '0x0', logIndex: '0x' + n.toString(16), topics: [], transactionHash: '0x' + n };
}

describe('routeLogsByAddress', () => {
  it('groups interleaved tokens, preserving per-token order', () => {
    const { groups, unknown } = routeLogsByAddress([log(A, 1), log(B, 2), log(A, 3), log(B, 4)], new Set([A, B]));
    expect(unknown).toBe(0);
    expect(groups.get(A)!.map((l) => l.logIndex)).toEqual(['0x1', '0x3']);
    expect(groups.get(B)!.map((l) => l.logIndex)).toEqual(['0x2', '0x4']);
  });

  it('matches mixed-case log addresses against lowercase known set', () => {
    const { groups } = routeLogsByAddress([log(A.toUpperCase().replace('0X', '0x'), 1), log('0xAbAbAbAbAbAbAbAbAbAbAbAbAbAbAbAbAbAbAbAb', 2)], new Set([A, '0x' + 'ab'.repeat(20)]));
    expect(groups.get(A)).toHaveLength(1);
    expect(groups.get('0x' + 'ab'.repeat(20))).toHaveLength(1);
  });

  it('ignores and counts logs outside the set', () => {
    const { groups, unknown } = routeLogsByAddress([log(A, 1), log(C, 2), log(C, 3)], new Set([A, B]));
    expect(unknown).toBe(2);
    expect([...groups.keys()]).toEqual([A]);
  });
});

describe('buildBatchQueries', () => {
  it('uses one address array and the shared topic shapes', () => {
    const qs = buildBatchQueries([
      { address: A, treasuries: [], redemptions: [] },
      { address: B.toUpperCase().replace('0X', '0x'), treasuries: [], redemptions: [] },
    ]);
    expect(qs).toHaveLength(4);
    for (const q of qs) expect(q.address).toEqual([A, B]);
  });

  it('refuses when a token has its own non-platform union address', () => {
    expect(() =>
      buildBatchQueries([
        { address: A, treasuries: [], redemptions: [] },
        { address: B, treasuries: ['0x' + '9'.repeat(40)], redemptions: [] },
      ])
    ).toThrow(/identical policy queries/);
  });
});

describe('error classifiers', () => {
  it('recognizes a Cloudflare challenge only on 403', () => {
    expect(isChallengeResponse(403, '<title>Just a moment...</title>')).toBe(true);
    expect(isChallengeResponse(429, 'Just a moment...')).toBe(false);
    expect(isChallengeResponse(403, '{"error":"forbidden"}')).toBe(false);
  });
  it('recognizes the 100000 range error', () => {
    expect(isRangeError(new Error('eth_getLogs: RPC error -32000: only 100000 are allowed'))).toBe(true);
    expect(isRangeError(new Error('HTTP 429'))).toBe(false);
  });
});
