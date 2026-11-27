import { describe, it, expect } from 'vitest';
import { marketState, tradingDayOf, NYSE_HOLIDAYS } from '../src/market-calendar.js';

describe('marketState (24/5, ET sessions, NYSE holidays)', () => {
  it('weekday mid-session is open', () => {
    expect(marketState('2026-09-09T12:00:00.000Z')).toBe('open'); // Wed 08:00 ET
  });
  it('Friday 19:30 ET open; Friday 20:30 ET closed (session boundary at 20:00 ET)', () => {
    expect(marketState('2026-09-11T23:30:00.000Z')).toBe('open');   // Fri 19:30 EDT
    expect(marketState('2026-09-12T00:30:00.000Z')).toBe('closed'); // Fri 20:30 EDT -> Saturday's "session"
  });
  it('Sunday 19:30 ET closed; Sunday 20:30 ET open (Monday session starts Sunday 20:00 ET)', () => {
    expect(marketState('2026-09-13T23:30:00.000Z')).toBe('closed');
    expect(marketState('2026-09-14T00:30:00.000Z')).toBe('open');
    expect(tradingDayOf('2026-09-14T00:30:00.000Z')).toBe('2026-09-14'); // Monday
  });
  it('Labor Day 2026 (Sep 7) erases the whole session, including its Sunday-evening start', () => {
    expect(marketState('2026-09-07T12:00:00.000Z')).toBe('holiday'); // Mon 08:00 EDT
    expect(marketState('2026-09-07T01:00:00.000Z')).toBe('holiday'); // Sun 21:00 EDT -> Monday's session
  });
  it('Thanksgiving 2026 under EST offset', () => {
    expect(marketState('2026-11-26T15:00:00.000Z')).toBe('holiday'); // Thu 10:00 EST
  });
  it('holiday list covers 2026 and 2027 heads', () => {
    expect(NYSE_HOLIDAYS.has('2026-07-03')).toBe(true); // July 4th 2026 is a Saturday -> observed Friday
    expect(NYSE_HOLIDAYS.has('2027-01-01')).toBe(true);
  });
});
