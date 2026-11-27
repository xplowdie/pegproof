import { describe, it, expect } from 'vitest';
import { previousSession, sessionOf, US_EARLY_CLOSES, US_HOLIDAYS } from '../src/us-sessions.js';

const utc = (y: number, m: number, d: number, h: number, min = 0) => Date.UTC(y, m - 1, d, h, min) / 1000;

describe('US trading sessions', () => {
  it('a regular winter session is 14:30 to 21:00 UTC', () => {
    expect(sessionOf('2026-11-05')).toEqual({ open: utc(2026, 11, 5, 14, 30), close: utc(2026, 11, 5, 21) });
  });

  it('a regular summer session is 13:30 to 20:00 UTC', () => {
    expect(sessionOf('2026-07-06')).toEqual({ open: utc(2026, 7, 6, 13, 30), close: utc(2026, 7, 6, 20) });
  });

  it('daylight time starts on the second Sunday of March and ends on the first Sunday of November', () => {
    expect(sessionOf('2026-03-06')!.open).toBe(utc(2026, 3, 6, 14, 30));
    expect(sessionOf('2026-03-09')!.open).toBe(utc(2026, 3, 9, 13, 30));
    expect(sessionOf('2026-10-30')!.open).toBe(utc(2026, 10, 30, 13, 30));
    expect(sessionOf('2026-11-02')!.open).toBe(utc(2026, 11, 2, 14, 30));
  });

  it('weekends and holidays have no session', () => {
    expect(sessionOf('2026-11-07')).toBeNull();
    expect(sessionOf('2026-11-08')).toBeNull();
    expect(sessionOf('2026-11-26')).toBeNull();
    expect(sessionOf('2027-03-26')).toBeNull();
  });

  it('an early close ends at 13:00 New York time', () => {
    expect(sessionOf('2026-11-27')!.close).toBe(utc(2026, 11, 27, 18));
    expect(sessionOf('2026-12-24')!.close).toBe(utc(2026, 12, 24, 18));
  });

  it('the previous session skips weekends and holidays', () => {
    expect(previousSession('2026-11-30')).toBe('2026-11-27');
    expect(previousSession('2027-03-29')).toBe('2027-03-25');
    expect(previousSession('2026-11-05')).toBe('2026-11-04');
  });

  it('a day outside the calendar fails loudly instead of guessing', () => {
    expect(() => sessionOf('2028-01-03')).toThrow(/calendar/);
    expect(() => sessionOf('2025-12-31')).toThrow(/calendar/);
  });

  it('holds the published 2026 and 2027 lists', () => {
    expect(US_HOLIDAYS.size).toBe(20);
    expect([...US_EARLY_CLOSES]).toEqual(['2026-11-27', '2026-12-24', '2027-11-26']);
  });
});

describe('session helpers for the multiplier rule', () => {
  it('nextSession skips weekends and holidays', async () => {
    const { nextSession } = await import('../src/us-sessions.js');
    expect(nextSession('2026-11-04')).toBe('2026-11-05');
    expect(nextSession('2026-11-25')).toBe('2026-11-27');
    expect(nextSession('2027-03-25')).toBe('2027-03-29');
  });

  it('newYorkDay is the New York calendar day of an instant', async () => {
    const { newYorkDay } = await import('../src/us-sessions.js');
    expect(newYorkDay(utc(2026, 11, 5, 3))).toBe('2026-11-04');
    expect(newYorkDay(utc(2026, 11, 5, 5))).toBe('2026-11-05');
    expect(newYorkDay(utc(2026, 7, 6, 3, 59))).toBe('2026-07-05');
    expect(newYorkDay(utc(2026, 7, 6, 4))).toBe('2026-07-06');
  });
});
