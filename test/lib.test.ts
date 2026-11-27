import { describe, it, expect } from 'vitest';
import { daysToBlocks, CHAINS } from '../registry/src/chains.js';

describe('daysToBlocks', () => {
  it('converts days to a bigint block count per chain', () => {
    expect(daysToBlocks('rh', 1)).toBe(855_000n);
    expect(daysToBlocks('arb', 0.5)).toBe(172_800n);
  });
  it('chains carry the documented ids', () => {
    expect(CHAINS.rh.id).toBe(4663);
    expect(CHAINS.arb.id).toBe(42161);
  });
});
