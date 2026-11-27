import { describe, it, expect } from 'vitest';
import { classify } from '../src/ingest.js';
import { REGISTRY } from '../src/registry.gen.js';

/**
 * For every token the live REGISTRY marks `emission: 'treasury'`, a mint into the treasury and a
 * treasury-to-distribution transfer must classify as 'mint'/'issue', never the 'transfer' fallback
 * (which feeds no detector). It reads the real registry so newly generated entries are covered too.
 */

const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
// A generic "holder the treasury pays out to" recipient, not asserted as treasury-specific.
const DISTRIBUTION_ADDR = '0x1a18a8b96eac3f980133a18402d04194f1faa4e7';

describe('classify() against the live registry never yields transfer for treasury-emission tokens', () => {
  const treasuryTokens = REGISTRY.filter((e) => e.emission === 'treasury');

  it('the registry has at least one treasury-emission token', () => {
    expect(treasuryTokens.length).toBeGreaterThan(0);
  });

  it.each(treasuryTokens.map((e) => [e.ticker, e] as const))(
    '%s: mint into the known treasury classifies as mint, and a treasury outflow classifies as issue (never transfer)',
    (_ticker, entry) => {
      expect(entry.treasuries.length).toBeGreaterThan(0); // defensive: a 'treasury' entry must actually list one

      for (const treasury of entry.treasuries) {
        // mint -> treasury: from===ZERO takes precedence over any treasury check (classify()'s
        // own documented precedence) -> 'mint', regardless of the destination being a treasury.
        expect(classify(ZERO_ADDR, treasury, entry.treasuries)).toBe('mint');

        // treasury -> distribution: from is a known treasury, to is not -> 'issue', never the
        // 'transfer' fallback that feeds no detector.
        expect(classify(treasury, DISTRIBUTION_ADDR, entry.treasuries)).toBe('issue');
        expect(classify(treasury, DISTRIBUTION_ADDR, entry.treasuries)).not.toBe('transfer');
      }
    }
  );
});
