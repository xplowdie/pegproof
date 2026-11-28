import { describe, it, expect } from 'vitest';
import { TOOLS } from '../src/mcp/tools.js';

// What an assistant cannot work out from the answers alone (the 11-28 claude.ai connector test): it
// assumed 18 decimals, took three calls to date events from snapshots, and read "no open flags" as
// "the full history matches". The descriptions say it once.
const desc = (name: string) => TOOLS.find((t) => t.name === name)!.description;

describe('tool descriptions', () => {
  it("get_token_summary: what the event counts count, over which blocks, the unit and the full-history check", () => {
    const d = desc('get_token_summary');
    expect(d).toContain('events_24h and events_7d count the mints, burns, issues and redeems in the last 24 and 168 buckets of 36,000 blocks');
    expect(d).toContain('Robinhood Chain makes about 9 blocks a second');
    expect(d).toContain('Amounts are raw units with 18 decimals');
    expect(d).toContain('history is the hourly check of its supply against its full mint and burn history');
  });

  it('list_token_events: promises no transfers, and says events carry blocks, not times', () => {
    const d = desc('list_token_events');
    expect(d).not.toMatch(/transfer/i);
    expect(d).toContain('every mint, burn, issue and redeem');
    expect(d).toContain('Events carry block numbers, not times: Robinhood Chain makes about 9 blocks a second');
    expect(d).toContain('Amounts are raw units with 18 decimals');
  });
});
