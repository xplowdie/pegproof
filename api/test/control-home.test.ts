import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import app from '../src/index.js';
import { applySchema, budgetDb } from './helpers/d1-budget.js';
import { REGISTRY } from '../src/registry.gen.js';
import { ISSUER_FACTS } from '../src/curated.gen.js';
import { controlRows, readComparison } from '../src/comparison.js';
import { homeFigures } from '../src/home-figures.js';
import { renderControlHome } from '../src/render/control-home.js';
import { escapeHtml } from '../src/render/layout.js';
import type { SiteEvent } from '../src/events.js';

// The home page as a first screen for someone new to tokenized stocks (spec 2026-11-26-home-first-screen).

// The registry's own count (205 since 2026-11-20).
const N = REGISTRY.length;
const VERDICT = /suspect|suspicious|official|fraud|scam|fake|malicious|counterfeit|\bsafe\b|recommend/i;

async function seed(time = new Date(Date.now() - 5 * 60_000).toISOString(), history: Record<string, unknown> = { total: N, match: N, mismatch: 0, ledger_behind: 0, oldest_snap_block: 110_190_000, newest_snap_block: 110_190_000 }) {
  await applySchema(env.DB);
  const s = { as_of_time: time, as_of_block: 110_200_000, last_event_block: 110_200_000, tokens: [], history: { checked_at: time, ...history } };
  await env.DB.prepare('INSERT OR REPLACE INTO public_site_snapshot (id, json, as_of_time, as_of_block) VALUES (1, ?, ?, ?)').bind(JSON.stringify(s), time, s.as_of_block).run();
  await env.DB.prepare("INSERT OR REPLACE INTO robinhood_list_check (id, last_check_day, open_findings) VALUES (1, ?, '[]')").bind(time.slice(0, 10)).run();
}

const get = async (path: string, e: Record<string, unknown> = env) => app.fetch(new Request(`https://x${path}`), e as typeof env);
const visible = (html: string) => html.replace(/<(script|style)\b[\s\S]*?<\/\1>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const section = (html: string, id: string) => html.slice(html.indexOf(`id="${id}"`), html.indexOf('</section>', html.indexOf(`id="${id}"`)));
const card = (html: string, id: string) => html.slice(html.indexOf(`<article class="iss-card" data-issuer="${id}">`), html.indexOf('</article>', html.indexOf(`<article class="iss-card" data-issuer="${id}">`)));

describe('GET / — tokenized stocks, today', () => {
  beforeEach(async () => seed());

  it("xStocks' and Ondo's cards name Solana among their chains and, while the Solana reading is public, link their On Solana section", async () => {
    // Own hosts: the Cache API keys pages by URL, so on and off must not share one.
    const on = await (await app.fetch(new Request('https://sol-on.test/'), { ...env, SOL_DB: env.DB, SOLANA_PUBLIC: '1' } as typeof env)).text();
    for (const id of ['xstocks', 'ondo']) {
      expect(card(on, id)).toContain(`<p class="card-sol"><a href="/${id}#on-solana">On Solana: who holds each key, and what those keys do</a></p>`);
      // The same tokens on another chain: the count stays the lists' symbols (1,520 and 484 on the 2026-12-02 lists).
      expect(visible(card(on, id))).toMatch(/, Solana, [\d,]+ tokens /);
    }
    for (const id of ['robinhood', 'bstocks']) {
      expect(card(on, id)).not.toContain('on-solana');
      expect(visible(card(on, id))).not.toContain('Solana');
    }
    // Off (the test default): the chain is still named (it is on the issuers' lists), the card link is not there.
    const off = await (await app.fetch(new Request('https://sol-off.test/'), env)).text();
    expect(off).not.toContain('class="card-sol"');
    expect(visible(card(off, 'xstocks'))).toMatch(/, Solana, 1,520 tokens /);
    expect(visible(on)).not.toMatch(VERDICT);
  });

  it('opens with the title, one sentence on what it is, and a search for any stock', async () => {
    const res = await get('/');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<h1>Tokenized stocks, today</h1>');
    expect(html).toContain('Five issuers turn real company shares into tokens. Here is how big each one is and who controls it.');
    const form = html.slice(html.indexOf('<form class="home-search"'), html.indexOf('</form>', html.indexOf('<form class="home-search"')));
    expect(form).toContain('action="/search"');
    expect(form).toContain('name="q"');
    expect(form).toContain('placeholder="Find a stock: Tesla, NVDA, Apple…"');
    expect(html).toContain('Free to read, no account. pegproof has no token.');
    expect(html).toContain('<a href="/methodology">How we check</a>');
    expect(html.indexOf('<h1>')).toBeLessThan(html.indexOf('id="figures"'));
  });

  it('three figures, then the value of each issuer as bars, largest first, sourced', async () => {
    const html = await (await get('/')).text();
    const figures = section(html, 'figures');
    const labels = [...figures.matchAll(/<p class="tile-label">([^<]+)<\/p>/g)].map((m) => m[1]);
    expect(labels).toEqual(['Value on-chain', 'Stocks tokenized', 'Copycat tokens']);
    const rows = controlRows(await readComparison(env, new Date()));
    const valued = rows.filter((r) => r.value);
    const total = valued.reduce((s, r) => s + r.value!.usd, 0);
    expect(visible(figures)).toContain(`Value on-chain $${(total / 1e9).toFixed(2)}B`);
    expect(visible(figures)).toMatch(/Stocks tokenized [\d,]+ [\d,]+ on all three published lists/);
    expect(visible(figures)).toMatch(/Copycat tokens \d+ \d+ new this week/);
    const bars = [...figures.matchAll(/<li class="vbar" data-issuer="([a-z]+)">/g)].map((m) => m[1]);
    expect(bars).toEqual(valued.map((r) => r.id));
    expect(figures).toMatch(/Market data from [^<]+; not checked by pegproof\./);
  });

  it('five issuer cards in value order, each with its rosette and its create and change answers in plain words', async () => {
    const html = await (await get('/')).text();
    const rows = controlRows(await readComparison(env, new Date()));
    const ids = [...section(html, 'issuers').matchAll(/<article class="iss-card" data-issuer="([a-z]+)">/g)].map((m) => m[1]);
    expect(ids).toEqual(rows.map((r) => r.id));
    for (const r of rows) {
      const c = card(html, r.id);
      expect(c, r.id).toContain(`<a href="${r.page}">${escapeHtml(r.name)}</a>`);
      expect(c, r.id).toContain('class="rose"');
      const answers = ISSUER_FACTS.find((f) => f.issuer === r.id)!.answers!;
      expect(c, r.id).toContain(escapeHtml(answers.create.summary));
      expect(c, r.id).toContain(escapeHtml(answers.change.summary));
      expect(visible(c), r.id).not.toMatch(VERDICT);
    }
    expect(section(html, 'issuers')).toContain('<p class="ctl-legend">');
    // The slices carry the same words as the matrix rows and the /compare headers.
    expect(section(html, 'issuers')).toContain('Rosette slices clockwise from the top: who mints, code change, freeze, multiplier, supply.');
  });

  it("the Robinhood card carries the full-history result and the check's proof stamp", async () => {
    const html = await (await get('/')).text();
    const rh = card(html, 'robinhood');
    expect(visible(rh)).toContain(`Supply matches history: ${N} of ${N}`);
    expect(rh).toContain('<p class="proof"><span class="proof-bars" aria-hidden="true"></span>compared at block 110,190,000, 5 min ago</p>');
    expect(html).not.toContain('class="home-eq"');
  });

  it('a mismatch says how many differ, never N of N', async () => {
    await seed(undefined, { total: N, match: N - 2, mismatch: 2, ledger_behind: 0 });
    const rh = visible(card(await (await get('/')).text(), 'robinhood'));
    expect(rh).toContain(`Supply: 2 of ${N} differ from their history`);
    expect(rh).not.toContain(`${N} of ${N}`);
  });

  it("the stamp is the full-history check's own, at the blocks it compared", async () => {
    const hourAgo = new Date(Date.now() - 65 * 60_000).toISOString();
    await seed(undefined, { total: N, match: N, mismatch: 0, ledger_behind: 0, checked_at: hourAgo, oldest_checked_at: hourAgo, oldest_snap_block: 110_190_000, newest_snap_block: 110_190_040 });
    const rh = card(await (await get('/')).text(), 'robinhood');
    expect(rh).toContain('compared at blocks 110,190,000 to 110,190,040, 65 min ago</p>');
    expect(rh).not.toContain('110,200,000');
  });

  it('tokens waiting for the ledger: supply not checked yet for them', async () => {
    await seed(undefined, { total: N, match: N - 3, mismatch: 0, ledger_behind: 3 });
    expect(visible(card(await (await get('/')).text(), 'robinhood'))).toContain('Supply: 3 not checked yet');
  });

  it('/ has one h1 and no duplicate id', async () => {
    const html = await (await get('/')).text();
    expect(html.match(/<h1\b/g)).toHaveLength(1);
    const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
    expect(ids.length).toBe(new Set(ids).size);
  });

  it("/compare serves the issuers' lists", async () => {
    const res = await get('/compare');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('id="lists"');
    expect(html).toContain('action="/search"');
    expect(html).toContain('<title>pegproof — compare the issuers&#39; lists</title>');
  });

  it('the menu has the seven sections in order, Overview marked current', async () => {
    const html = await (await get('/')).text();
    expect(html).toContain(
      '<nav class="site-nav" aria-label="Site"><a href="/" aria-current="page">Overview</a><a href="/compare">Stocks</a><a href="/events">Events</a><a href="/reports">Reports</a><a href="/methodology#verifying-independently">Verify it yourself</a><a href="/methodology">How we check</a><a href="/docs">API and MCP</a></nav>'
    );
  });

  it('/ costs 1 statement with both switches off', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const res = await get('/', { ...env, DB: proxy });
    expect(res.status).toBe(200);
    expect(counts.statements).toBe(1);
  });

  it("no 'pill', 'R2', 'B20 summary' or verdict word in the visible text of /", async () => {
    const text = visible(await (await get('/')).text());
    expect(text).not.toMatch(/\bpills?\b/i);
    expect(text).not.toMatch(/\bR2\b/);
    expect(text).not.toMatch(/B20 summary/i);
    expect(text).not.toMatch(VERDICT);
  });
});

describe('This week', () => {
  const NOW = new Date('2026-11-26T12:00:00Z');
  const ev = (day: string, plain: string, state: SiteEvent['state'] = null): SiteEvent => ({ day, issuer: 'robinhood', symbol: null, text: `technical ${plain}`, plain, state, kind: state === 'red' ? 'exception' : state === 'open' ? 'open' : 'use', txs: [], href: '/events', question: null });

  async function render(events: SiteEvent[]) {
    await seed();
    const cmp = await readComparison(env, NOW);
    const rows = controlRows(cmp, NOW);
    return renderControlHome({ rows, events, figures: homeFigures(cmp, rows, NOW), now: NOW });
  }

  it('the events of the last 7 days in plain words, at most 5, with the open questions count and a link to /events', async () => {
    const week = ['2026-11-26', '2026-11-25', '2026-11-24', '2026-11-23', '2026-11-22', '2026-11-21'].map((d, i) => ev(d, `Event ${i}`, i === 0 ? 'red' : null));
    const html = await render([...week, ev('2026-11-01', 'Old event')]);
    const s = section(html, 'events');
    expect(s).toContain('<h2 id="events-h">This week</h2>');
    expect((s.match(/<li\b/g) ?? []).length).toBe(5);
    expect(s).toContain('Event 0');
    expect(s).not.toContain('technical Event 0');
    expect(s).not.toContain('Old event');
    expect(s).toMatch(/\d+ open questions?: looked at, not explained yet/);
    expect(s).toContain('<a href="/events">All events</a>');
  });

  it('a quiet week: "Recently" and the latest 3, never an empty box', async () => {
    const html = await render([ev('2026-11-10', 'A'), ev('2026-11-09', 'B'), ev('2026-11-08', 'C'), ev('2026-11-07', 'D')]);
    const s = section(html, 'events');
    expect(s).toContain('<h2 id="events-h">Recently</h2>');
    expect((s.match(/<li\b/g) ?? []).length).toBe(3);
    expect(s).toContain('2026-11-10');
  });
});
