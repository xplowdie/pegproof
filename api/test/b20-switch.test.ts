import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
// @ts-ignore - vitest pool-workers handles ?raw imports
import b20Schema from '../../b20/schema.sql?raw';
import app from '../src/index.js';
import { CORPORATE_ACTIONS, ISSUER_FACTS, OPEN_QUESTIONS } from '../src/curated.gen.js';
import { escapeHtml } from '../src/render/layout.js';
import { B20_AAVE_TOKENS } from '../src/render/b20-page.js';
import type { B20PublicSummary, B20PublicToken } from '../../b20/src/core/public-summary.js';
import { applySchema, budgetDb } from './helpers/d1-budget.js';
import { __resetGuardianForTest } from '../src/guardian.js';

const TSLAC = '0xb2000000000000000000001e800a7f5189430cd0';
/** A figure no page would print by chance: TSLAc's supply in the seeded summary. */
const FIGURE = '987654321987654321';
const DIFF = '424242';

const token = (over: Partial<B20PublicToken> = {}): B20PublicToken => ({
  address: TSLAC,
  symbol: 'TSLAc',
  name: 'Tesla Inc.',
  decimals: 18,
  isin: 'US88160R1014',
  aave: true,
  first_mint_date: '2026-10-01',
  listed_multiplier: '1',
  total_supply: FIGURE,
  checks_as_of_block: 38_000_000,
  supply: { status: 'mismatch', diff: DIFF, at_block: 38_000_000 },
  mint_path: { mints: 3, with_created: 3, without_created: [] },
  minters: [],
  allowance: {
    callers: [{ caller: '0x06fb2c28169d9f82d32339bc652b66558fababa8', amount: '1000000000000000000000', interval_s: 86400, max_per_window: '2000000000000000000000', configured_block: 1, configured_tx: '0x', removed: false, observed_max_window: '100000000000000000000', created_count: 3 }],
    history: [],
  },
  allowance_now: [{ caller: '0x06fb2c28169d9f82d32339bc652b66558fababa8', available: '1000000000000000000000', max: '1000000000000000000000', block: 38_000_000, block_time: 1_790_000_000 }],
  multiplier: { current: '1000000000000000000', pending: null, updates: [] },
  admin_events: 0,
  ...over,
});

async function apply(db: D1Database, sql: string) {
  const text = sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\n]*/g, '');
  for (const s of text.split(';').map((x) => x.trim()).filter(Boolean)) await db.prepare(s).run();
}

async function seed() {
  await applySchema(env.DB);
  await apply(env.DB, b20Schema);
  const summary: B20PublicSummary = { version: 1, built_at: new Date().toISOString(), list: { last_check_day: '2026-11-10', last_ok_at: null, tokens: 1 }, tokens: [token()], ...{ takes: TAKES } } as B20PublicSummary;
  await env.DB.prepare("INSERT INTO b20_public_summary (id, json, list_day, built_at) VALUES (1, ?, '2026-11-10', ?)").bind(JSON.stringify(summary), summary.built_at).run();
  await env.DB.prepare('INSERT INTO b20_cursor (id, start_block, last_block, updated_at) VALUES (1, 30000000, 38000100, ?)').bind(new Date().toISOString()).run();
}

/** Coinbase's 5 October takes of DKNGc, off its list: public only through the record of use, with the switch on. */
const TAKES = [
  { address: '0xb2000000000000000000009b870441031d4d8a41', symbol: 'DKNGc', event: 'Seized', block: 52_217_012, block_time: 1_791_223_371, tx_hash: '0x' + '7'.repeat(64), from: '0x3f81c5d9378eaeb5051ea0d6cace7e146daef098', amount: '1290264', listed: false },
  { address: '0xb2000000000000000000009b870441031d4d8a41', symbol: 'DKNGc', event: 'Seized', block: 52_217_028, block_time: 1_791_223_403, tx_hash: '0x' + '8'.repeat(64), from: '0x35b9ba2970fbc8fd8a32ae3fd6a3be8a07b20564', amount: '45', listed: false },
];

const ROUTES = ['/', '/compare', '/events', '/t/TSLA', '/coinbase', '/v1/issuers', '/v1/stock/TSLA', `/v1/lookup/${TSLAC}`, '/search?q=TSLAc', '/compare.csv', '/sitemap.xml', '/llms.txt', '/changes', '/ondo'];
/** /coinbase's static text already lists the eight Aave tokens' addresses (public on /b20 since 11-09). */
const PUBLIC_ON_COINBASE = new Set(B20_AAVE_TOKENS.map((t) => t.address.toLowerCase()));

async function fetchAll(e: Record<string, unknown>): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const r of ROUTES) {
    const res = await app.fetch(new Request(`https://x${r}`), e as typeof env);
    out[r] = `${res.headers.get('Location') ?? ''}\n${await res.text()}`;
  }
  return out;
}

describe('the B20 switch', () => {
  beforeEach(seed);

  it('off: no Coinbase figure, address or curated Coinbase entry on any route, and 0 statements on the B20 database', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const pages = await fetchAll({ ...env, B20_DB: proxy, B20_PUBLIC: '0' });
    for (const [route, body] of Object.entries(pages)) {
      expect(body, route).not.toContain(FIGURE);
      expect(body, route).not.toContain(DIFF);
      if (route.startsWith('/v1/lookup/')) {
        // The answer echoes the address asked about; what must stay out is a Coinbase match.
        expect(JSON.parse(body.slice(body.indexOf('\n') + 1)).matches, route).toEqual([]);
      } else if (!(route === '/coinbase' && PUBLIC_ON_COINBASE.has(TSLAC))) {
        expect(body.toLowerCase(), route).not.toContain(TSLAC);
      }
      for (const q of OPEN_QUESTIONS.filter((x) => x.issuer === 'coinbase')) expect(body, route).not.toContain(q.title);
      for (const r of CORPORATE_ACTIONS.reviews.filter((x) => x.chain_id === 8453)) expect(body, route).not.toContain(r.tx_hash);
    }
    expect(counts.statements).toBe(0);
  });

  it('on: Coinbase rows, figures and the lookup match appear, one statement per route on the B20 database', async () => {
    for (const route of ['/', '/compare', '/compare.csv', '/t/TSLA', '/v1/issuers', '/v1/stock/TSLA', `/v1/lookup/${TSLAC}`, '/coinbase']) {
      const { proxy, counts } = budgetDb(env.DB);
      const res = await app.fetch(new Request(`https://x${route}`), { ...env, B20_DB: proxy, B20_PUBLIC: '1' } as typeof env);
      expect(res.status, route).toBe(200);
      const body = await res.text();
      expect(counts.statements, route).toBe(1);
      if (['/t/TSLA', '/v1/stock/TSLA', `/v1/lookup/${TSLAC}`].includes(route)) expect(body.toLowerCase(), route).toContain(TSLAC);
      if (route === '/compare' || route === '/compare.csv') expect(body, route).toContain('TSLAc');
      // The supply answer leaves its placeholder; the documented role answers keep their own wording.
      if (route === '/') expect(body, route).not.toContain('not read yet</span> with the first B20 report</span>');
    }
    const lookup = (await (await app.fetch(new Request(`https://x/v1/lookup/${TSLAC}`), { ...env, B20_DB: env.DB, B20_PUBLIC: '1' } as typeof env)).json()) as any;
    expect(lookup.matches.map((m: any) => [m.issuer, m.chain_id])).toEqual([['coinbase', 8453]]);
    const home = await (await app.fetch(new Request('https://x/compare'), { ...env, B20_DB: env.DB, B20_PUBLIC: '1' } as typeof env)).text();
    expect(home).toContain('<th scope="col">Coinbase<span class="muted">1, list read 2026-11-10</span></th>');
  });

  it("on: /coinbase and the home show Coinbase's four role answers as read, the seizures under the freeze answer", async () => {
    const answers = ISSUER_FACTS.find((f) => f.issuer === 'coinbase')!.answers!;
    const e = { ...env, B20_DB: env.DB, B20_PUBLIC: '1' } as typeof env;
    const page = await (await app.fetch(new Request('https://x/coinbase'), e)).text();
    for (const q of ['create', 'change', 'freeze', 'multiplier'] as const) {
      expect(answers[q].holders.length, q).toBeGreaterThan(0);
      // The issuer page shows each answer's full text; the home shows the summary.
      expect(page, q).toContain(escapeHtml(answers[q].text));
    }
    expect(page).toContain('DKNGc');
    const home = await (await app.fetch(new Request('https://x/'), e)).text();
    expect(home).toContain(escapeHtml(answers.change.summary));
  });

  it("list_address_issuers answers what /v1/lookup answers; Base's list is read only with the switch on", async () => {
    for (const on of ['0', '1']) {
      __resetGuardianForTest();
      const e = { ...env, B20_DB: env.DB, B20_PUBLIC: on, PUBLIC_LIMITER: undefined } as typeof env;
      await caches.default.delete(`https://x/v1/lookup/${TSLAC}`);
      const http = (await (await app.fetch(new Request(`https://x/v1/lookup/${TSLAC}`), e)).json()) as any;
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_address_issuers', arguments: { address: TSLAC } } });
      const result = ((await (await app.fetch(new Request('https://x/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }), e)).json()) as any).result;
      expect(result.structuredContent, on).toEqual(http);
      expect(http.chains_read.includes(8453), on).toBe(on === '1');
      expect(http.matches.map((m: any) => m.issuer), on).toEqual(on === '1' ? ['coinbase'] : []);
    }
  });
});

describe("Coinbase's figures on the stock page", () => {
  beforeEach(seed);

  it('on: /t/TSLA folds TSLAc\'s B20 figures; off: nothing of Coinbase', async () => {
    await caches.default.delete('https://x/t/TSLA');
    const on = await (await app.fetch(new Request('https://x/t/TSLA'), { ...env, B20_DB: env.DB, B20_PUBLIC: '1' } as typeof env)).text();
    const fold = on.slice(on.indexOf('<details class="fold" id="coinbase-detail">'), on.indexOf('</details>', on.indexOf('id="coinbase-detail"')));
    expect(fold).toContain('<summary class="fold-h">Coinbase TSLAc: supply, mint path, multiplier</summary>');
    expect(fold).toContain('<li><b>Supply:</b> differs by 0.000000000000424242 TSLAc at block 38,000,000.</li>');
    expect(fold).toContain('<li><b>Mint path:</b> 3 of 3 mints went through Coinbase&#39;s supply manager with their Created event.</li>');
    expect(fold).toContain('<li><b>Multiplier:</b> ×1.</li>');
    expect(fold).toContain('<li><b>Mint allowance:</b> 1,000 TSLAc per 24 hours, all of it available now (read at Base block 38,000,000, ');
    expect(fold).toContain('<a href="/coinbase">All of Coinbase&#39;s checks</a>');
    // The Cache API persists across requests in this isolate: evict the page the first request stored.
    await caches.default.delete('https://x/t/TSLA');
    const off = await (await app.fetch(new Request('https://x/t/TSLA'), { ...env, B20_DB: env.DB, B20_PUBLIC: '0' } as typeof env)).text();
    expect(off).not.toContain('coinbase-detail');
    expect(off).not.toContain('TSLAc');
  });
});

describe('/coinbase with the home blocks', () => {
  beforeEach(seed);

  it('on: its tokens, control, then checks (with b20-verify), facts and open questions folded, events last', async () => {
    const html = await (await app.fetch(new Request('https://x/coinbase'), { ...env, B20_DB: env.DB, B20_PUBLIC: '1' } as typeof env)).text();
    const at = (m: string) => html.indexOf(m);
    const order = ['<section id="its-tokens"', '<section id="control"', '<details class="fold" id="checks">', '<details class="fold" id="facts">', '<details class="fold" id="questions">', '<section id="happened"'].map(at);
    expect(order.every((x) => x > 0), order.join(',')).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html.slice(at('id="checks"'), at('id="facts"'))).toContain('Re-run these checks yourself');
    expect(html).toContain('<p class="hcard-t">One key</p>');
    expect(html).toContain('<a href="/events/coinbase">');
    // Under "Who mints": how much can be minted now, across the listed tokens.
    const control = html.slice(at('<section id="control"'), at('<details class="fold" id="checks">'));
    expect(control).toContain('<p class="muted">Across the 1 token, 1 has its full allowance available now; the most minted in any 24 hours so far is 10% of the allowance (TSLAc).</p>');
  });

  it("on: Coinbase's uses reach /events/coinbase, /events and /coinbase's 'What happened', not the home", async () => {
    const USE = { day: '2026-11-19', kind: 'redeem_paused', tokens: ['TSLAc'], token_count: 1, on_manager: false, role: null, account: null, policy: null, scopes: [], features: [], entries: 0, senders: ['0x2fb501c548aa3fe46811855c69be64ce72aebcdd'], txs: ['0x' + '9'.repeat(64)], more: 0, logs: 1 };
    await env.DB.prepare("UPDATE b20_public_summary SET json = json_set(json, '$.uses', json(?)) WHERE id = 1").bind(JSON.stringify([USE])).run();
    // Another host: the Worker caches pages by URL, and other tests here fetch these paths.
    const get = async (p: string) => (await app.fetch(new Request(`https://uses.test${p}`), { ...env, B20_DB: env.DB, B20_PUBLIC: '1' } as typeof env)).text();
    const SENT = 'Coinbase paused redemptions of TSLAc';
    for (const p of ['/events/coinbase', '/events', '/coinbase']) expect(await get(p), p).toContain(SENT);
    expect(await get('/')).not.toContain(SENT);
  });

  it("on: its tokens count Base's from the B20 list, not 'not counted here'", async () => {
    const html = await (await app.fetch(new Request('https://x/coinbase'), { ...env, B20_DB: env.DB, B20_PUBLIC: '1' } as typeof env)).text();
    const tokens = html.slice(html.indexOf('<section id="its-tokens"'), html.indexOf('</section>', html.indexOf('<section id="its-tokens"')));
    expect(tokens).toMatch(/<li>Base: \d[\d,]* tokens on the issuer&#39;s list(, read at block [\d,]+)?<\/li>/);
    expect(tokens).not.toContain('not counted here');
  });
});

describe('/compare with B20 on', () => {
  beforeEach(seed);

  it("with Coinbase's whole list in its column (150 tokens, more than its 138), /compare stays under 500,000 characters", async () => {
    const { stockIndex } = await import('../src/stocks.js');
    const keys = [...stockIndex().values()].sort((a, b) => b.tokens.length - a.tokens.length).slice(0, 150).map((s) => s.key);
    const tokens = keys.map((k, i) => token({ address: '0xb2' + i.toString(16).padStart(38, '0'), symbol: `${k}c`, name: `${k} Inc.`, isin: null }));
    const summary = { version: 1, built_at: new Date().toISOString(), list: { last_check_day: '2026-11-10', last_ok_at: null, tokens: tokens.length }, tokens, takes: TAKES };
    await env.DB.prepare('UPDATE b20_public_summary SET json = ? WHERE id = 1').bind(JSON.stringify(summary)).run();
    const html = await (await app.fetch(new Request('https://x/compare'), { ...env, B20_DB: env.DB, B20_PUBLIC: '1' } as typeof env)).text();
    expect(html).toContain('<th scope="col">Coinbase<span class="muted">150, list read 2026-11-10</span></th>');
    expect(html.length).toBeLessThan(500_000);
  });
});

describe("Coinbase's takes behind the switch", () => {
  beforeEach(seed);

  it('off: no Seized and no DKNGc on any route', async () => {
    const pages = await fetchAll({ ...env, B20_DB: env.DB, B20_PUBLIC: '0' });
    for (const [route, body] of Object.entries(pages)) {
      expect(body, route).not.toContain('Seized');
      expect(body, route).not.toContain('DKNGc');
      expect(body.toLowerCase(), route).not.toContain('0xb2000000000000000000009b870441031d4d8a41');
    }
  });

  it('on: /coinbase says how often and when, under the freeze answer', async () => {
    const html = await (await app.fetch(new Request('https://x/coinbase'), { ...env, B20_DB: env.DB, B20_PUBLIC: '1' } as typeof env)).text();
    const freeze = html.slice(html.indexOf('Can tokens be frozen or taken?'));
    expect(freeze).toContain('Seized tokens not on its list 2 times; last on 5 October 2026 (DKNGc).');
    expect(html).toContain(`https://basescan.org/tx/0x${'7'.repeat(64)}`);
  });
});

describe('a stock only Coinbase lists', () => {
  beforeEach(seed);
  const CAKEC = '0xb200000000000000000000f215e4c890cfb7176b';
  const on = { ...env, B20_DB: env.DB, B20_PUBLIC: '1' } as typeof env;
  // Another host: the Worker caches pages by URL, and other tests here fetch these paths.
  const get = (p: string, e: typeof env = on) => app.fetch(new Request(`https://cake.test${p}`, { redirect: 'manual' }), e);
  const addCake = () =>
    env.DB.prepare("UPDATE b20_public_summary SET json = json_insert(json, '$.tokens[#]', json(?)) WHERE id = 1")
      .bind(JSON.stringify(token({ address: CAKEC, symbol: 'CAKEc', name: 'Cheesecake Factory Inc', isin: 'US1630721017', aave: false })))
      .run();

  it('has a page at its key, a JSON stock, and a page by its name that redirects to the key', async () => {
    await addCake();
    const page = await get('/t/CAKE');
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(CAKEC);
    const byName = await get('/t/cheesecake');
    expect(byName.status).toBe(301);
    expect(byName.headers.get('location')).toBe('/t/CAKE');
    const json = await get('/v1/stock/CAKE');
    expect(json.status).toBe(200);
    expect(JSON.stringify(await json.json())).toContain(CAKEC);
  });

  it('/compare links its row', async () => {
    await addCake();
    expect(await (await get('/compare')).text()).toContain('href="/t/CAKE"');
  });

  it('is not found while B20 is off', async () => {
    await addCake();
    expect((await get('/t/CAKE', env)).status).toBe(404);
    expect((await get('/stock/CAKE', env)).status).toBe(404);
    expect((await get(`/t/${CAKEC}`, env)).status).toBe(404);
  });

  it('/stock/{key} and /t/{Base address} lead to its page, as for any stock', async () => {
    await addCake();
    const stock = await get('/stock/cake');
    expect([stock.status, stock.headers.get('location')]).toEqual([301, '/t/CAKE']);
    const byAddress = await get(`/t/${CAKEC}`);
    expect([byAddress.status, byAddress.headers.get('location')]).toEqual([301, '/t/CAKE']);
    // A Coinbase token of a stock other issuers list too: its stock's page.
    const tslac = await get(`/t/${TSLAC}`);
    expect([tslac.status, tslac.headers.get('location')]).toEqual([301, '/t/TSLA']);
  });

  it("a company name under /t/ leads to its stock's page when it names one stock, as the site search does", async () => {
    const tesla = await get('/t/tesla', env);
    expect([tesla.status, tesla.headers.get('location')]).toEqual([301, '/t/TSLA']);
  });
});
