import { describe, it, expect, beforeEach } from 'vitest';
import {
  classify as backfillClassify,
  findActivityStartBlock,
  buildInsertStatement,
  chunkStatements,
  buildPolicyQueries,
} from '../scripts/backfill-token-history.js';
import { classify as realClassify } from '../src/ingest.js';
import { PLATFORM_TREASURY_ADDRESSES, PLATFORM_REDEMPTION_ADDRESSES } from '../src/registry.gen.js';

/**
 * Cross-check: the script keeps its own copy of ingest.ts's classify(), and both must give identical
 * output across a case matrix. The matrix includes the real platform treasury/redemption addresses,
 * since the copy once lacked the unconditional platform-set checks and dummy-only addresses cannot
 * show that: exposed-token shape (own lists empty), mixed shape (own lists differ from platform),
 * and mint/burn precedence over the platform checks.
 */

const EMISSION = '0x7777777777777777777777777777777777777a77';
const REDEMPTION = '0x4444444444444444444444444444444444444a44';
const USER = '0x5555555555555555555555555555555555555a55';
const OTHER = '0x6666666666666666666666666666666666666a66';
const ZERO = '0x0000000000000000000000000000000000000000';
const PLATFORM_TREASURY = PLATFORM_TREASURY_ADDRESSES[0];
const PLATFORM_REDEMPTION = PLATFORM_REDEMPTION_ADDRESSES[0];

describe('classify() cross-check between backfill-token-history.ts and ingest.ts', () => {
  const matrix: Array<{ from: string; to: string; treasuries: string[]; redemptions: string[] }> = [
    { from: ZERO, to: EMISSION, treasuries: [EMISSION], redemptions: [REDEMPTION] },
    { from: ZERO, to: REDEMPTION, treasuries: [EMISSION], redemptions: [REDEMPTION] },
    { from: ZERO, to: USER, treasuries: [EMISSION], redemptions: [REDEMPTION] },
    { from: REDEMPTION, to: ZERO, treasuries: [EMISSION], redemptions: [REDEMPTION] },
    { from: EMISSION, to: ZERO, treasuries: [EMISSION], redemptions: [REDEMPTION] },
    { from: USER, to: ZERO, treasuries: [EMISSION], redemptions: [REDEMPTION] },
    { from: EMISSION, to: USER, treasuries: [EMISSION], redemptions: [REDEMPTION] },
    { from: USER, to: EMISSION, treasuries: [EMISSION], redemptions: [REDEMPTION] },
    { from: USER, to: REDEMPTION, treasuries: [EMISSION], redemptions: [REDEMPTION] },
    { from: REDEMPTION, to: USER, treasuries: [EMISSION], redemptions: [REDEMPTION] },
    { from: USER, to: OTHER, treasuries: [EMISSION], redemptions: [REDEMPTION] },
    { from: USER, to: EMISSION, treasuries: [EMISSION], redemptions: [] },
    { from: USER, to: REDEMPTION, treasuries: [EMISSION], redemptions: [] },
    { from: USER, to: OTHER, treasuries: [], redemptions: [] },
    // --- real platform addresses, exposed-token shape (own lists EMPTY) ---
    { from: PLATFORM_TREASURY, to: USER, treasuries: [], redemptions: [] }, // 'issue' via platform set alone
    { from: USER, to: PLATFORM_TREASURY, treasuries: [], redemptions: [] }, // 'redeem' via platform set alone
    { from: PLATFORM_REDEMPTION, to: USER, treasuries: [], redemptions: [] }, // 'transfer' fallback via platform redemption set
    { from: USER, to: PLATFORM_REDEMPTION, treasuries: [], redemptions: [] }, // 'redeem' via platform redemption set
    // --- mixed shape — own lists non-empty but DIFFERENT from the platform addresses ---
    { from: PLATFORM_TREASURY, to: USER, treasuries: [EMISSION], redemptions: [REDEMPTION] },
    { from: USER, to: PLATFORM_TREASURY, treasuries: [EMISSION], redemptions: [REDEMPTION] },
    { from: USER, to: PLATFORM_REDEMPTION, treasuries: [EMISSION], redemptions: [REDEMPTION] },
    // --- mint/burn precedence still wins over the platform checks ---
    { from: ZERO, to: PLATFORM_TREASURY, treasuries: [], redemptions: [] }, // still 'mint', never 'issue'
    { from: PLATFORM_REDEMPTION, to: ZERO, treasuries: [], redemptions: [] }, // still 'burn', never 'transfer'
  ];

  it.each(matrix.map((c) => [`${c.from}->${c.to}`, c] as const))('%s', (_label, c) => {
    const backfillResult = backfillClassify(c.from, c.to, c.treasuries, c.redemptions);
    const realResult = realClassify(c.from, c.to, c.treasuries, c.redemptions);
    expect(backfillResult).toBe(realResult);
  });

  it('redemptions defaults to [] when omitted, identically on both sides', () => {
    expect(backfillClassify(USER, REDEMPTION, [EMISSION])).toBe(realClassify(USER, REDEMPTION, [EMISSION]));
  });

  it('a platform-address transfer for an exposed token (own lists empty) is never classified as a dropped transfer by either side', () => {
    // Backfill once returned 'transfer' (dropped) here while ingest returned 'issue'/'redeem' (stored).
    expect(backfillClassify(PLATFORM_TREASURY, USER, [], [])).toBe('issue');
    expect(backfillClassify(USER, PLATFORM_TREASURY, [], [])).toBe('redeem');
    expect(backfillClassify(USER, PLATFORM_REDEMPTION, [], [])).toBe('redeem');
  });
});

describe('findActivityStartBlock (exponential/galloping search + binary search, over injected hasActivityUpTo)', () => {
  /** A token whose earliest event sits at `firstActivityBlock`; hasActivityUpTo only needs to be monotonic. */
  function makeHasActivityUpTo(firstActivityBlock: bigint | null) {
    return async (x: bigint) => firstActivityBlock !== null && x >= firstActivityBlock;
  }
  let callCount: number;
  function counting(fn: (x: bigint) => Promise<boolean>) {
    return async (x: bigint) => {
      callCount += 1;
      return fn(x);
    };
  }

  beforeEach(() => {
    callCount = 0;
  });

  it('finds activity close to the search floor — few doublings needed', async () => {
    const result = await findActivityStartBlock(counting(makeHasActivityUpTo(5_000n)), 0n, 100_000n, 1000n);
    expect(result).toBe(5_000n);
  });

  it('finds activity far from the floor: several doublings, then exact binary search', async () => {
    const result = await findActivityStartBlock(counting(makeHasActivityUpTo(90_000n)), 0n, 100_000n, 1000n);
    expect(result).toBe(90_000n);
  });

  it('activity exactly at the search floor — resolved with a single call, no search needed', async () => {
    const result = await findActivityStartBlock(counting(makeHasActivityUpTo(0n)), 0n, 50_000n, 1000n);
    expect(result).toBe(0n);
    expect(callCount).toBe(1);
  });

  it('activity exactly at toBlock itself', async () => {
    const toBlock = 100_000n;
    const result = await findActivityStartBlock(counting(makeHasActivityUpTo(toBlock)), 0n, toBlock, 1000n);
    expect(result).toBe(toBlock);
  });

  it('no activity down to the floor returns toBlock', async () => {
    const toBlock = 50_000n;
    const result = await findActivityStartBlock(counting(makeHasActivityUpTo(null)), 0n, toBlock, 1000n);
    expect(result).toBe(toBlock);
  });

  it('converges in a bounded, logarithmic number of calls', async () => {
    const toBlock = 60_000_000n;
    const first = 56_000_000n; // realistic: a token deployed near the current chain tip
    await findActivityStartBlock(counting(makeHasActivityUpTo(first)), 0n, toBlock, 2_000_000n);
    expect(callCount).toBeLessThan(40); // ~5 doublings (2M,4M,8M,16M,32M -> past 56M) + a bounded bisection
  });
});

describe('buildInsertStatement', () => {
  const log = {
    address: '0xC9A981fee1f9dec688bb123ccdecc63d0debfc4e',
    blockHash: '0xaaaa',
    blockNumber: '0x64', // 100
    data: '0x' + (5n).toString(16).padStart(64, '0'),
    logIndex: '0x2',
    topics: [
      '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
      '0x0000000000000000000000000000000000000000000000000000000000000',
      '0x000000000000000000000000' + USER.slice(2),
    ],
    transactionHash: '0xbeef',
  };

  it('produces a token-scoped INSERT OR IGNORE with the classified fields', () => {
    const sql = buildInsertStatement('0xc9a981fee1f9dec688bb123ccdecc63d0debfc4e', log, 'mint');
    expect(sql).toContain('INSERT OR IGNORE INTO events');
    expect(sql).toContain("SELECT id, 100, '0xaaaa', '0xbeef', 2,");
    expect(sql).toContain("'mint'");
    expect(sql).toContain("FROM tokens WHERE address = '0xc9a981fee1f9dec688bb123ccdecc63d0debfc4e';");
  });

  it('escapes an embedded single quote in any string field', () => {
    const evil = { ...log, transactionHash: "0xbeef'; DROP TABLE events; --" };
    const sql = buildInsertStatement('0xabc', evil, 'transfer');
    // The quote is doubled (standard SQL escaping), so it stays inside its string literal.
    expect(sql).toContain("'0xbeef''; DROP TABLE events; --'");
  });
});

describe('chunkStatements', () => {
  it('splits into chunks of at most `perFile`, preserving order', () => {
    const statements = Array.from({ length: 125 }, (_, i) => `S${i}`);
    const chunks = chunkStatements(statements, 50);
    expect(chunks.length).toBe(3);
    expect(chunks[0].length).toBe(50);
    expect(chunks[1].length).toBe(50);
    expect(chunks[2].length).toBe(25);
    expect(chunks.flat()).toEqual(statements);
  });

  it('an exact multiple produces no trailing empty chunk', () => {
    const statements = Array.from({ length: 100 }, (_, i) => `S${i}`);
    expect(chunkStatements(statements, 50).length).toBe(2);
  });

  it('empty input produces zero chunks', () => {
    expect(chunkStatements([], 50)).toEqual([]);
  });
});

describe('buildPolicyQueries', () => {
  // from/to queries must be scoped to the union of treasuries and redemptions, as in ingest.ts, not
  // independently; the assertions check both addresses appear in both the from- and to-union queries.
  it('policy queries mirror ingest: mints, burns, from-union, to-union, never a bare transfer scan', () => {
    const qs = buildPolicyQueries('0xtoken', ['0xaaa...'], ['0xbbb...']);
    expect(qs).toHaveLength(4);
    const ZERO32 = '0x' + '0'.repeat(64);
    expect(qs[0].topics[1]).toBe(ZERO32); // mints: from == 0x0
    expect(qs[1].topics[2]).toBe(ZERO32); // burns: to == 0x0
    // Both unions carry treasuries and redemptions: a token with treasuries=[A], redemptions=[B] sees A and B in each.
    expect(qs[2].topics[1]).toEqual(
      expect.arrayContaining([expect.stringContaining('aaa'), expect.stringContaining('bbb')])
    ); // from IN (treasuries ∪ redemptions)
    expect(qs[3].topics[2]).toEqual(
      expect.arrayContaining([expect.stringContaining('aaa'), expect.stringContaining('bbb')])
    ); // to IN (treasuries ∪ redemptions)
  });

  it('a token with only treasuries still gets both unions: 4 queries, not 3', () => {
    // The to-query was once dropped whenever redemptions was empty.
    const qs = buildPolicyQueries('0xtoken', ['0xaaa...'], []);
    expect(qs).toHaveLength(4);
    expect(qs[2].topics[1]).toEqual(expect.arrayContaining([expect.stringContaining('aaa')]));
    expect(qs[3].topics[2]).toEqual(expect.arrayContaining([expect.stringContaining('aaa')]));
  });

  it('a token with only redemptions still gets both unions: 4 queries, not 3', () => {
    const qs = buildPolicyQueries('0xtoken', [], ['0xbbb...']);
    expect(qs).toHaveLength(4);
    expect(qs[2].topics[1]).toEqual(expect.arrayContaining([expect.stringContaining('bbb')]));
    expect(qs[3].topics[2]).toEqual(expect.arrayContaining([expect.stringContaining('bbb')]));
  });

  // The union also folds in the platform treasury/redemption addresses: tokens that don't self-declare
  // them would otherwise never fetch a log landing on a platform address.
  it('a token with no own treasuries or redemptions still gets unions scoped to the platform addresses', () => {
    const qs = buildPolicyQueries('0xtoken', [], []);
    expect(qs).toHaveLength(4);
    expect(qs[2].topics[1]).toEqual(expect.arrayContaining([expect.stringContaining(PLATFORM_TREASURY_ADDRESSES[0].slice(2, 8))]));
    expect(qs[3].topics[2]).toEqual(expect.arrayContaining([expect.stringContaining(PLATFORM_REDEMPTION_ADDRESSES[0].slice(2, 8))]));
  });

  it('the union always includes the platform addresses, even when the token declares different own ones', () => {
    const qs = buildPolicyQueries('0xtoken', ['0xaaa...'], ['0xbbb...']);
    const fromUnion = qs[2].topics[1] as string[];
    const toUnion = qs[3].topics[2] as string[];
    expect(fromUnion).toEqual(expect.arrayContaining([addressToTopicForAssertion(PLATFORM_TREASURY_ADDRESSES[0])]));
    expect(toUnion).toEqual(expect.arrayContaining([addressToTopicForAssertion(PLATFORM_REDEMPTION_ADDRESSES[0])]));
  });
});

/** Test-local mirror of addressToTopic, so the expected topics aren't derived from the function under test. */
function addressToTopicForAssertion(addr: string): string {
  return '0x' + addr.slice(2).toLowerCase().padStart(64, '0');
}
