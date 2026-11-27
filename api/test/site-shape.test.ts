import { beforeAll, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import app from '../src/index.js';
import { applySchema } from './helpers/d1-budget.js';

// Every page sits in the new frame: one title, ids that a skip link or contents link can trust, the
// sidebar, no middle dot. Phase-2 pages keep their old bodies; this checks the frame did not break them.
const ROUTES = ['/', '/t/TSLA', '/t/HOOD', '/robinhood', '/coinbase', '/compare', '/events', '/reports', '/methodology', '/docs', '/status', '/changes', '/t/ZZZZNOTATICKER'];
const pages: Record<string, { status: number; html: string }> = {};
const unlimited = { ...env, PUBLIC_LIMITER: undefined } as typeof env;

beforeAll(async () => {
  await applySchema(env.DB);
  const time = new Date(Date.now() - 5 * 60_000).toISOString();
  const s = { as_of_time: time, as_of_block: 110_200_000, last_event_block: 110_200_000, tokens: [], history: { total: 203, match: 203, mismatch: 0, ledger_behind: 0, checked_at: time } };
  await env.DB.prepare('INSERT OR REPLACE INTO public_site_snapshot (id, json, as_of_time, as_of_block) VALUES (1, ?, ?, ?)').bind(JSON.stringify(s), time, s.as_of_block).run();
  await env.DB.prepare("INSERT OR REPLACE INTO robinhood_list_check (id, last_check_day, open_findings) VALUES (1, ?, '[]')").bind(time.slice(0, 10)).run();
  for (const r of ROUTES) {
    const res = await app.fetch(new Request(`https://x${r}`), unlimited);
    pages[r] = { status: res.status, html: await res.text() };
  }
});

const visible = (html: string) => html.replace(/<(script|style)\b[\s\S]*?<\/\1>/g, ' ').replace(/<[^>]+>/g, ' ');

describe('the frame on every page', () => {
  for (const r of ROUTES) {
    it(`${r}: one h1, unique ids, the sidebar, no middle dot`, () => {
      const { html } = pages[r]!;
      expect(html.match(/<h1\b/g), r).toHaveLength(1);
      const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
      expect(ids.filter((id, i) => ids.indexOf(id) !== i), r).toEqual([]);
      expect(html, r).toContain('<aside class="sidebar">');
      expect(html, r).toContain('<main id="main"');
      expect(visible(html), r).not.toContain('·');
    });
  }

  it('the 404 page is a 404 inside the frame', () => {
    expect(pages['/t/ZZZZNOTATICKER']!.status).toBe(404);
  });

  it('/t/TSLA carries no class containing "red"', () => {
    expect(pages['/t/TSLA']!.html).not.toMatch(/class="[^"]*red/);
  });

  it('/compare stays under 500 KB with the bigger stylesheet', () => {
    expect(new TextEncoder().encode(pages['/compare']!.html).length).toBeLessThan(500_000);
  });
});
