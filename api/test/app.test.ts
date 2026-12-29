import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { applySchema } from './helpers/schema.js';
import app, * as entry from '../src/index.js';
import { FINDINGS_MD, METHODOLOGY_MD } from '../src/docs.gen.js';
import type { Env } from '../src/env.js';
import { escapeHtml } from '../src/html.js';
import { cachedStatus, forgetStatus } from '../src/status.js';
import { GONE_TEXT, SECURITY_TXT } from '../src/texts.js';

const get = (path: string, e: Env = env as unknown as Env, init?: RequestInit) => app.fetch(new Request(`https://pegproof.com${path}`, init), e);

async function seedRobinhood(matched: number, mismatched: number) {
  await applySchema(env.DB);
  await env.DB.exec('DELETE FROM token_history_proof; DELETE FROM balance_snapshots; DELETE FROM cursors; DELETE FROM tokens');
  const tokens = matched + mismatched + 1;
  for (let i = 1; i <= tokens; i++) {
    await env.DB.prepare("INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (?, ?, ?, 18, 'treasury', '[]')")
      .bind(i, `0x${i.toString(16).padStart(40, '0')}`, `T${i}`)
      .run();
  }
  for (let i = 1; i <= matched + mismatched; i++) {
    await env.DB.prepare("INSERT INTO token_history_proof (token_id, snap_block, net, total_supply, diff, status, checked_at) VALUES (?, 100, '1', '1', '0', ?, '2026-12-17T08:10:38.000Z')")
      .bind(i, i <= matched ? 'match' : 'mismatch')
      .run();
    await env.DB.prepare("INSERT INTO balance_snapshots (token_id, ts, block, block_hash, total_supply) VALUES (?, '2026-12-17T06:20:38.000Z', 100, '0xabc', '1')")
      .bind(i)
      .run();
  }
  await env.DB.prepare("INSERT INTO cursors (id, last_block, last_block_hash, updated_at) VALUES (1, 140179618, '0xabc', '2026-12-17T09:00:49.832Z')").run();
}

async function seedOthers() {
  const b20 = (env as unknown as Env).B20_DB;
  await applySchema(b20, 'b20');
  await b20.exec('DELETE FROM b20_public_summary; DELETE FROM b20_cursor');
  await b20.prepare("INSERT INTO b20_public_summary (id, json, built_at) VALUES (1, ?, '2026-12-17T09:00:43.581Z')").bind(JSON.stringify({ tokens: [{}, {}, {}] })).run();
  await b20.prepare("INSERT INTO b20_cursor (id, start_block, last_block, updated_at) VALUES (1, 1, 71532484, '2026-12-17T09:00:43.581Z')").run();
  const sol = (env as unknown as Env).SOL_DB;
  await applySchema(sol, 'solana');
  await sol.exec('DELETE FROM sol_summary');
  for (const [issuer, tokens] of [['xstocks', 1540], ['ondo', 484]] as const) {
    await sol.prepare("INSERT INTO sol_summary (issuer, json, built_at) VALUES (?, ?, '2026-12-17T09:00:22.000Z')").bind(issuer, JSON.stringify({ tokens, read_at: '2026-12-17T09:00:22.000Z' })).run();
  }
}

describe('the home page', () => {
  beforeEach(async () => {
    forgetStatus();
    await seedRobinhood(3, 0);
    await seedOthers();
  });

  it('shows one status line per running check, read from each database', async () => {
    const res = await get('/');
    expect(res.status).toBe(200);
    const html = await res.text();
    const text = html.replace(/<[^>]+>/g, '');
    expect(text).toContain('3 of 4 Robinhood Stock Tokens have a supply equal to their full mint and burn history; 1 was not compared in the last check. Checked hourly, last at 2026-12-17 08:10 UTC.');
    expect(text).toContain('up to block 140,179,618 at 2026-12-17 09:00 UTC');
    expect(html).toContain('<time datetime="2026-12-17T08:10:38.000Z">2026-12-17 08:10 UTC</time>');
    expect(html).toContain('3 Coinbase B20 tokens.');
    expect(html).toContain('1,540 xStocks and 484 Ondo mints.');
  });

  it('says how many tokens do not match, when any does not', async () => {
    await seedRobinhood(2, 1);
    expect(await (await get('/')).text()).toContain('2 of 4 Robinhood Stock Tokens have a supply equal to their full mint and burn history; 1 does not; 1 was not compared in the last check.');
  });

  it('names the tokens the last check did not compare', async () => {
    await env.DB.prepare('DELETE FROM token_history_proof WHERE token_id = 3').run();
    expect(await (await get('/')).text()).toContain('2 of 4 Robinhood Stock Tokens have a supply equal to their full mint and burn history; 2 were not compared in the last check.');
  });

  it('does not count a match on a supply reading more than three hours older than the check', async () => {
    const readAt = (ts: string) => env.DB.prepare('UPDATE balance_snapshots SET ts = ? WHERE token_id = 3').bind(ts).run();
    await readAt('2026-12-17T05:10:38.000Z');
    expect(await (await get('/')).text()).toContain('3 of 4 Robinhood Stock Tokens');
    forgetStatus();
    await readAt('2026-12-17T05:10:37.999Z');
    expect(await (await get('/')).text()).toContain('2 of 4 Robinhood Stock Tokens have a supply equal to their full mint and burn history; 2 were not compared in the last check.');
  });

  it('keeps showing a mismatch, however old its supply reading', async () => {
    await seedRobinhood(2, 1);
    await env.DB.prepare("UPDATE balance_snapshots SET ts = '2026-12-10T00:00:00.000Z' WHERE token_id = 3").run();
    expect(await (await get('/')).text()).toContain('; 1 does not; 1 was not compared in the last check.');
  });

  it('reads the databases at most once a minute, however many views', async () => {
    const e = env as unknown as Env;
    const first = await cachedStatus(e, 1_000);
    await seedRobinhood(1, 0);
    expect(await cachedStatus(e, 60_999)).toBe(first);
    expect((await cachedStatus(e, 61_000)).robinhood?.matched).toBe(1);
  });

  it('says a source is not readable rather than show a missing issuer as zero, or a time it cannot read', async () => {
    const sol = (env as unknown as Env).SOL_DB;
    await sol.exec("DELETE FROM sol_summary WHERE issuer = 'ondo'");
    await env.DB.prepare("UPDATE cursors SET updated_at = '<b>x</b>' WHERE id = 1").run();
    const html = await (await get('/')).text();
    expect(html).toContain('<dt>Solana</dt><dd>Its database is not readable right now.</dd>');
    expect(html.replace(/<[^>]+>/g, '')).toContain('up to block 140,179,618 at unknown.');
    expect(html).not.toContain('<b>x</b>');
  });

  it('keeps the findings readable when a database cannot be read', async () => {
    const down = { prepare: () => { throw new Error('down'); } } as unknown as D1Database;
    const e = { ...(env as unknown as Env), B20_DB: down, SOL_DB: down };
    const html = await (await get('/', e)).text();
    expect(html).toContain('<dt>Base</dt><dd>Its database is not readable right now.</dd>');
    expect(html).toContain('<dt>Solana</dt><dd>Its database is not readable right now.</dd>');
    expect(html).toContain('SOXX');
  });

  it('renders every finding with its transactions, one h1 on the page, no script, and says pegproof has no token', async () => {
    const res = await get('/');
    const html = await res.text();
    const findings = [...FINDINGS_MD.matchAll(/^## (\d{4}-\d{2}-\d{2}): (.+)$/gm)].map((m) => [m[1]!, m[2]!]);
    expect(findings.length).toBe([...FINDINGS_MD.matchAll(/^## /gm)].length);
    const literal = (s: string) => escapeHtml(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const headline = (title: string) => {
      const [where, ...what] = title.split(', ');
      return `<span class="where">${literal(where!)}</span><span class="title">${literal(what.join(', '))}</span>`;
    };
    for (const [date, title] of findings) {
      expect(html).toMatch(
        new RegExp(`<article class="finding" id="([a-z0-9-]+)"><a class="serial" href="#\\1"><time datetime="${date}">${date}</time></a><div class="entry"><h3>${headline(title)}</h3>`)
      );
      expect(html).toMatch(new RegExp(`<li><a href="#[a-z0-9-]+"><time class="serial" datetime="${date}">${date}</time><span>${headline(title)}</span></a></li>`));
    }
    const listed = [...html.matchAll(/<li><a href="#([a-z0-9-]+)"><time class="serial"/g)].map((m) => m[1]);
    expect(listed).toEqual([...html.matchAll(/<article class="finding" id="([a-z0-9-]+)"/g)].map((m) => m[1]));
    expect(html.match(/<h1/g)).toHaveLength(1);
    expect(html).toContain('href="https://robinhoodchain.blockscout.com/tx/');
    expect(html).not.toContain('<script');
    expect(html).toContain('pegproof has no token');
    expect(html).toContain('<a href="/" aria-current="page">Findings</a>');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
  });
});

describe('the other routes', () => {
  it('serves the methodology, and both documents as Markdown', async () => {
    const methodology = await (await get('/methodology')).text();
    expect(methodology).toContain('id="full-history-reconciliation"');
    expect(methodology).toContain('<a href="/methodology" aria-current="page">Methodology</a>');
    expect(await (await get('/methodology.md')).text()).toBe(METHODOLOGY_MD);
    expect(await (await get('/findings.md')).text()).toBe(FINDINGS_MD);
  });

  // The Workers runtime reads every export of the entry file as a handler: a string there stops `wrangler dev`.
  it('exports nothing but the worker from the entry file', () => {
    expect(Object.keys(entry)).toEqual(['default']);
  });

  it('serves security.txt, not yet expired', async () => {
    const res = await get('/.well-known/security.txt');
    expect(await res.text()).toBe(SECURITY_TXT);
    const expires = Date.parse(SECURITY_TXT.match(/^Expires: (.+)$/m)![1]!);
    expect(expires).toBeGreaterThan(Date.now());
  });

  it('lists the two pages in the sitemap', async () => {
    const xml = await (await get('/sitemap.xml')).text();
    expect([...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1])).toEqual(['https://pegproof.com/', 'https://pegproof.com/methodology']);
  });

  it('sends links to the old pages to the findings', async () => {
    for (const path of ['/t/AAPL', '/stock/AAPL', '/robinhood', '/robinhood/tokens', '/xstocks', '/coinbase', '/compare', '/events/ondo', '/status', '/docs/mcp', '/reports/2026-w47']) {
      const res = await get(path);
      expect([path, res.status, res.headers.get('location')]).toEqual([path, 301, '/']);
    }
  });

  it('says the API, the MCP server and the data files are gone', async () => {
    const paths = ['/v1/address/0x0000000000000000000000000000000000000001', '/v1/solana', '/api/v1/incidents', '/mcp', '/openapi.json', '/llms.txt', '/.well-known/x402', '/.well-known/mcp.json', '/registry.json', '/tokens.csv', '/changes.xml', '/t/AAPL/verify.sh', '/t/AAPL/series.csv'];
    for (const path of paths) {
      const res = await get(path);
      expect([path, res.status]).toEqual([path, 410]);
      expect(await res.text()).toBe(GONE_TEXT);
    }
    expect((await get('/mcp', undefined, { method: 'POST', body: '{}' })).status).toBe(410);
  });

  it('answers 404 for anything else, and 503 everywhere when switched off', async () => {
    expect((await get('/nothing-here')).status).toBe(404);
    expect((await get('/', { ...(env as unknown as Env), PUBLIC_ENABLED: '0' })).status).toBe(503);
  });
});
