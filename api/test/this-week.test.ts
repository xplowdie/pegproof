import { describe, it, expect } from 'vitest';
import { catalogueLookAlikes, thisWeek } from '../src/this-week.js';
import type { OpenQuestion } from '../src/open-questions.js';
import type { SiteSnapshot } from '../src/reads.js';
import type { Change } from '../src/changes.js';

const NOW = new Date('2026-11-10T12:00:00.000Z');
const q = (over: Partial<OpenQuestion>): OpenQuestion => ({
  id: 'x',
  issuer: 'robinhood',
  pill: 'minters',
  state: 'open',
  tokens: [],
  txs: [],
  title: 'Seven SGOV mints to one address not linked to Robinhood',
  detail: 'd',
  since: '2026-11-06',
  actions: [{ date: '2026-11-06', what: 'asked' }],
  ...over,
});
const snapshot = {
  as_of_time: '2026-11-10T11:55:00.000Z',
  as_of_block: 1,
  last_event_block: 1,
  tokens: [],
  aggregates: { total_usd: 0, priced_tokens: 0, measured_7d: 2, grew_7d: 1, shrank_7d: 1, flat_7d: 0, top_growing: [{ ticker: 'MOD', change_7d_pct: 653.2 }], top_shrinking: [{ ticker: 'APP', change_7d_pct: -82.4 }] },
} as unknown as SiteSnapshot;
const change = (date: string, title: string, link?: string): Change => ({ date, id: `${date}-x`, title, text: 't', link });

describe('thisWeek', () => {
  it('the last seven days across issuers, newest first', () => {
    const lines = thisWeek(NOW, {
      snapshot,
      questions: [q({}), q({ id: 'old', since: '2026-10-01', title: 'old' })],
      changes: [change('2026-11-09', "Coinbase's stock tokens on Base", '/coinbase'), change('2026-10-20', 'too old')],
      lookAlikes: [
        { first_seen: '2026-11-09', ticker: 'TSLA' },
        { first_seen: '2026-11-09', ticker: 'GME' },
        { first_seen: '2026-10-21', ticker: 'NVDA' },
      ],
      b20Public: false,
    });
    expect(lines.map((l) => [l.day, l.text])).toEqual([
      ['2026-11-10', 'Biggest 7-day supply rise: MOD +653%. Biggest fall: APP −82%.'],
      ['2026-11-09', 'Two new look-alikes catalogued on Robinhood Chain: GME, TSLA.'],
      ['2026-11-09', "Coinbase's stock tokens on Base"],
      ['2026-11-06', 'Open question: Seven SGOV mints to one address not linked to Robinhood'],
    ]);
    expect(lines[2]!.href).toBe('/coinbase');
  });

  it("a Coinbase question stays out while B20 is off", () => {
    const input = { snapshot: null, questions: [q({ issuer: 'coinbase', title: 'about Coinbase' })], changes: [], lookAlikes: [] };
    expect(thisWeek(NOW, { ...input, b20Public: false })).toEqual([]);
    expect(thisWeek(NOW, { ...input, b20Public: true }).map((l) => l.issuer)).toEqual(['coinbase']);
  });

  it('nothing in the week: no lines', () => {
    expect(thisWeek(NOW, { snapshot: null, questions: [], changes: [], lookAlikes: [], b20Public: false })).toEqual([]);
  });
});

describe('catalogueLookAlikes', () => {
  it('every catalogued look-alike with the day it was first seen and the ticker it copies', () => {
    const all = catalogueLookAlikes();
    expect(all.length).toBeGreaterThan(5);
    for (const l of all) {
      expect(l.first_seen).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(l.ticker).toMatch(/^[A-Z0-9.]+$/);
    }
  });
});
