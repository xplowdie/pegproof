import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import app from '../src/index.js';
import { freshnessText } from '../src/render/home-page.js';
import type { SiteSnapshot } from '../src/reads.js';
import { applySchema } from './helpers/d1-budget.js';

const ADBE = '0x232b8ed6377be97813853b0ac104c4cda8378d1b';

function snapshotAt(time: string, withTokens = true): SiteSnapshot {
  return {
    as_of_time: time,
    as_of_block: 110_200_000,
    last_event_block: 110_200_000,
    tokens: (withTokens ? [{ address: ADBE, ticker: 'ADBE', history: { status: 'match', diff: '0', checked_at: time } }] : []) as unknown as SiteSnapshot['tokens'],
  };
}

async function seed(time = new Date(Date.now() - 5 * 60_000).toISOString(), withTokens = true) {
  await applySchema(env.DB);
  const s = snapshotAt(time, withTokens);
  await env.DB.prepare('INSERT INTO public_site_snapshot (id, json, as_of_time, as_of_block) VALUES (1, ?, ?, ?)').bind(JSON.stringify(s), time, s.as_of_block).run();
  await env.DB.prepare("INSERT INTO robinhood_list_check (id, last_check_day, open_findings) VALUES (1, ?, '[]')").bind(time.slice(0, 10)).run();
}

const get = async (path: string, e: Record<string, unknown> = env) => app.fetch(new Request(`https://x${path}`), e as typeof env);

describe('GET /robinhood — today\'s home, moved', () => {
  // The old page reads every summary field of a token; its own tests (pages.test.ts) seed full rows.
  beforeEach(async () => seed(undefined, false));

  it('serves the Robinhood index page', async () => {
    const res = await get('/robinhood');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<title>pegproof — tokenized stock supply on Robinhood Chain</title>');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=60');
  });
});

describe('freshnessText', () => {
  const NOW = new Date('2026-11-10T12:00:00.000Z');
  it('N min ago from the cursor, behind in words after an hour, facts by day', () => {
    expect(freshnessText({ kind: 'cursor', block: 110_200_000, time: '2026-11-10T11:55:00.000Z' }, NOW)).toBe('checked up to block 110,200,000, 5 min ago');
    expect(freshnessText({ kind: 'cursor', block: 1, time: '2026-11-10T11:59:40.000Z' }, NOW)).toBe('checked up to block 1, just now');
    expect(freshnessText({ kind: 'cursor', block: 1, time: '2026-11-10T09:00:00.000Z' }, NOW)).toBe('checked up to block 1 at 2026-11-10 09:00 UTC; the monitor is behind');
    expect(freshnessText({ kind: 'facts', day: '2026-11-09' }, NOW)).toBe('facts read on 2026-11-09');
    expect(freshnessText(null, NOW)).toBe('not checked yet');
  });
});
