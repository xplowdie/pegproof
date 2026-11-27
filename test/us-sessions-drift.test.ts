import { describe, it, expect } from 'vitest';
import { NYSE_HOLIDAYS } from '../collector/src/market-calendar.js';
import { US_HOLIDAYS } from '../registry/src/us-sessions.js';

// registry/src keeps its own copy (it is exported without the collector); the two must not drift.
describe('holiday lists', () => {
  it('the multiplier rule and the collector use the same NYSE holidays', () => {
    expect([...US_HOLIDAYS].sort()).toEqual([...NYSE_HOLIDAYS].sort());
  });
});
