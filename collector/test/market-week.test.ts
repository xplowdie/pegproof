import { describe, it, expect } from 'vitest';
import { isoWeeksInYear } from '../src/market-week.js';

describe('isoWeeksInYear', () => {
  it('53 when 1 January is a Thursday, or a Wednesday in a leap year; otherwise 52', () => {
    expect(isoWeeksInYear(2020)).toBe(53); // Wednesday, leap
    expect(isoWeeksInYear(2026)).toBe(53); // Thursday
    expect(isoWeeksInYear(2027)).toBe(52);
    expect(isoWeeksInYear(2025)).toBe(52); // Wednesday, not leap
  });
});
