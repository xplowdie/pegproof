import { describe, it, expect } from 'vitest';
import { MULTIPLIER_SELECTOR } from '../src/env.js';

describe('env', () => {
  it('should export MULTIPLIER_SELECTOR as a hex string', () => {
    expect(MULTIPLIER_SELECTOR).toBe('0xa60bf13d');
    expect(typeof MULTIPLIER_SELECTOR).toBe('string');
    expect(MULTIPLIER_SELECTOR).toMatch(/^0x[a-f0-9]{8}$/);
  });
});
