import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import app from '../src/index.js';
import { renderEventsPage } from '../src/render/events-page.js';
import type { SiteEvent } from '../src/events.js';
import { applySchema, budgetDb } from './helpers/d1-budget.js';
import { RECORD } from './helpers/control-record.js';

const TX = '0x' + 'ab'.repeat(32);
const ev = (over: Partial<SiteEvent>): SiteEvent => ({
  day: '2026-11-04', issuer: 'robinhood', symbol: 'SOXX', text: 'The 3-for-1 split took effect a trading day early.', plain: 'Robinhood set SOXX\'s multiplier to ×3 a trading day early', state: 'red', txs: [TX], href: '/t/0x0', question: 'multiplier', ...over,
});

describe('/events, rendered', () => {
  it('newest first, with tags in words', () => {
    const html = renderEventsPage([ev({ day: '2026-11-06', symbol: 'SGOV', state: 'open', text: '7 mints to a contract not linked to Robinhood.' }), ev({})]);
    expect(html).toContain('<h1>What happened</h1>');
    expect(html).toContain('<title>pegproof — what happened</title>');
    expect(html.indexOf('SGOV (Robinhood)')).toBeLessThan(html.indexOf('SOXX (Robinhood)'));
    expect(html).toContain('>?</span> open question');
    expect(html).toContain('>≠</span> exception');
  });

  it('transactions link to the explorer', () => {
    const html = renderEventsPage([ev({})]);
    expect(html).toContain(`href="https://robinhoodchain.blockscout.com/tx/${TX}"`);
    expect(renderEventsPage([ev({ issuer: 'coinbase', symbol: 'TSLAc' })])).toContain(`href="https://basescan.org/tx/${TX}"`);
  });

  it('empty list says so', () => {
    expect(renderEventsPage([])).toContain('Nothing seen yet.');
  });
});

describe('GET /events', () => {
  beforeEach(async () => {
    await applySchema(env.DB);
    const time = new Date(Date.now() - 5 * 60_000).toISOString();
    const s = { as_of_time: time, as_of_block: 110_200_000, last_event_block: 110_200_000, tokens: [] };
    await env.DB.prepare('INSERT INTO public_site_snapshot (id, json, as_of_time, as_of_block) VALUES (1, ?, ?, ?)').bind(JSON.stringify(s), time, s.as_of_block).run();
    await env.DB.prepare("INSERT INTO robinhood_list_check (id, last_check_day, open_findings) VALUES (1, ?, '[]')").bind(time.slice(0, 10)).run();
  });

  it('serves the events for 1 statement with both switches off', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request('https://x/events'), { ...env, DB: proxy } as typeof env);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<h1>What happened</h1>');
    expect(html).toContain('look-alike');
    expect(counts.statements).toBe(1);
  });
});

describe("Robinhood's uses of its powers on /events and /robinhood", () => {
  beforeEach(async () => {
    await applySchema(env.DB);
    const time = new Date(Date.now() - 5 * 60_000).toISOString();
    const s = { as_of_time: time, as_of_block: 110_200_000, last_event_block: 110_200_000, tokens: [], control: RECORD };
    await env.DB.prepare('INSERT INTO public_site_snapshot (id, json, as_of_time, as_of_block) VALUES (1, ?, ?, ?)').bind(JSON.stringify(s), time, s.as_of_block).run();
    await env.DB.prepare("INSERT INTO robinhood_list_check (id, last_check_day, open_findings) VALUES (1, ?, '[]')").bind(time.slice(0, 10)).run();
  });

  const ids = (html: string) => [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);

  it('/events lists them newest first among the others, still 1 statement, one h1, no duplicate ids', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const html = await (await app.fetch(new Request('https://x/events'), { ...env, DB: proxy } as typeof env)).text();
    expect(counts.statements).toBe(1);
    const paused = html.indexOf('Paused every token');
    const blockedNov = html.indexOf('>Blocked an account once<');
    expect(blockedNov).toBeGreaterThan(-1);
    expect(paused).toBeGreaterThan(blockedNov);
    expect(html.indexOf('Blocked accounts 246 times and unblocked accounts 3 times')).toBeGreaterThan(paused);
    expect(html).toContain('href="/robinhood#record"');
    expect(html).toContain(`href="https://robinhoodchain.blockscout.com/tx/${RECORD.paused.uses[0]!.paused.tx}"`);
    expect(html.match(/<h1\b/g)).toHaveLength(1);
    expect(new Set(ids(html)).size).toBe(ids(html).length);
  });

  it('/robinhood: what happened carries them, and #record is where the record is', async () => {
    const html = await (await app.fetch(new Request('https://x/robinhood'), env)).text();
    const happened = html.slice(html.indexOf('id="happened-h"'));
    expect(happened).toContain('Paused every token');
    expect(happened).toContain('>Blocked an account once<');
    expect(ids(html).filter((i) => i === 'record')).toHaveLength(1);
    expect(html.indexOf('id="record"')).toBeLessThan(html.indexOf('id="happened-h"'));
    expect(html.match(/<h1\b/g)).toHaveLength(1);
    expect(new Set(ids(html)).size).toBe(ids(html).length);
  });

  it('the home leaves them out: the issuer page and /events carry them', async () => {
    const html = await (await app.fetch(new Request('https://x/'), env)).text();
    expect(html).not.toContain('Paused every token');
  });
});
