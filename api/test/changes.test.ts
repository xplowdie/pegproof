import { describe, it, expect, beforeEach } from 'vitest';
import { env as rawEnv } from 'cloudflare:test';
import app from '../src/index.js';
import { __resetGuardianForTest } from '../src/guardian.js';
import { CHANGES, changesRss, renderChangesPage, type Change } from '../src/changes.js';
import { renderLayout } from '../src/render/layout.js';
import { llmsTxt, sitemapXml } from '../src/discovery.js';
import { PAGE_CSS } from '../src/render/styles.js';

// The dated "What's new" page and its RSS feed: outside readers (HEY Research Lab among them) count
// each entry as a public update, so every entry must be dated, unique and stable.

const env = { ...rawEnv, PUBLIC_LIMITER: undefined };
const get = (path: string) => app.fetch(new Request(`https://x${path}`), env);

describe('changes list', () => {
  it('every entry is dated, newest first, with a unique stable id and no verdict words', () => {
    expect(CHANGES.length).toBeGreaterThan(5);
    const ids = new Set<string>();
    for (const [i, c] of CHANGES.entries()) {
      expect(c.date, c.id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Number.isNaN(Date.parse(`${c.date}T00:00:00Z`)), c.id).toBe(false);
      expect(c.id, c.id).toMatch(/^\d{4}-\d{2}-\d{2}-[a-z0-9-]+$/);
      expect(c.id.startsWith(c.date), c.id).toBe(true);
      expect(ids.has(c.id), c.id).toBe(false);
      ids.add(c.id);
      if (i > 0) expect(c.date <= CHANGES[i - 1]!.date, c.id).toBe(true);
      expect(`${c.title} ${c.text}`, c.id).not.toMatch(/\b(safe|scam|guarantee[ds]?|risk-free)\b/i);
    }
  });
});

describe('the comparison in What\'s new', () => {
  it('the comparison entry links the home; the Coinbase entries link /coinbase', () => {
    expect(CHANGES.find((c) => /^\d{4}-\d{2}-\d{2}-comparison$/.test(c.id))!.link).toBe('/');
    expect(CHANGES.find((c) => c.id === '2026-11-26-control-reads')!.link).toBe('/coinbase');
    expect(CHANGES.find((c) => c.id === '2026-11-09-coinbase-base')!.link).toBe('/coinbase');
    expect(CHANGES.some((c) => c.link === '/b20')).toBe(false);
    expect(CHANGES.find((c) => c.id.endsWith('-coinbase-record'))!.link).toBe('/events/coinbase');
    expect(CHANGES.find((c) => c.id.endsWith('-incidents-token'))!.link).toBe('/docs');
    expect(CHANGES.find((c) => c.id.endsWith('-find-token-issuers'))!.link).toBe('/docs/mcp');
  });
});

describe('/changes page', () => {
  beforeEach(() => __resetGuardianForTest());

  it('lists every entry, newest first, each with its date and an anchor', async () => {
    const res = await get('/changes');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toMatch(/^text\/html/);
    const html = await res.text();
    expect(html).toContain('<h1>What\'s new</h1>');
    expect(html).toContain('<a href="/changes.xml">RSS feed</a>');
    for (const c of CHANGES) {
      expect(html, c.id).toContain(`id="${c.id}"`);
      expect(html, c.id).toContain(`<time datetime="${c.date}">${c.date}</time>`);
    }
    expect(html.indexOf(`id="${CHANGES[0]!.id}"`)).toBeLessThan(html.indexOf(`id="${CHANGES[CHANGES.length - 1]!.id}"`));
  });

  it('groups the entries by month, newest first, each month a section in On this page; entries keep their anchors', () => {
    const html = renderChangesPage([
      { date: '2026-11-29', id: '2026-11-29-b', title: 'B', text: 'b' },
      { date: '2026-11-02', id: '2026-11-02-a', title: 'A', text: 'a' },
      { date: '2026-10-05', id: '2026-10-05-launch', title: 'Live', text: 'l' },
    ]);
    const at = (s: string) => html.indexOf(s);
    expect(at('<h2 id="2026-11">November 2026</h2>')).toBeGreaterThan(-1);
    expect(at('<h2 id="2026-11">November 2026</h2>')).toBeLessThan(at('<li id="2026-11-29-b">'));
    expect(at('<li id="2026-11-02-a">')).toBeLessThan(at('<h2 id="2026-10">October 2026</h2>'));
    expect(at('<h2 id="2026-10">October 2026</h2>')).toBeLessThan(at('<li id="2026-10-05-launch">'));
    expect(html).toContain('<li id="2026-11-29-b"><h3><time datetime="2026-11-29">2026-11-29</time>: B</h3>');
    const rail = html.slice(at('<nav class="otp"'), html.indexOf('</nav>', at('<nav class="otp"')));
    expect([...rail.matchAll(/href="#([^"]+)">([^<]+)</g)].map((m) => [m[1], m[2]])).toEqual([['2026-11', 'November 2026'], ['2026-10', 'October 2026']]);
  });

  it('is a plain dated list, not a numbered one', () => {
    expect(PAGE_CSS).toContain('.changes { list-style: none; padding-left: 0; }');
    expect(PAGE_CSS).toContain('.changes time { color: var(--muted); font-variant-numeric: tabular-nums; }');
  });

  it('escapes entry text', () => {
    const html = renderChangesPage([{ date: '2026-01-02', id: '2026-01-02-x', title: 'A & <b>', text: 'x < y', link: '/docs?a=1&b=2' }]);
    expect(html).toContain('A &amp; &lt;b&gt;');
    expect(html).toContain('x &lt; y');
    expect(html).toContain('href="/docs?a=1&amp;b=2"');
  });
});

describe('/changes.xml feed', () => {
  beforeEach(() => __resetGuardianForTest());

  it('is RSS 2.0 with one item per entry, a permalink and a stable guid', async () => {
    const res = await get('/changes.xml');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/rss+xml; charset=utf-8');
    const xml = await res.text();
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">')).toBe(true);
    expect(xml).toContain('<atom:link href="https://pegproof.com/changes.xml" rel="self" type="application/rss+xml"/>');
    expect(xml.match(/<item>/g)?.length).toBe(CHANGES.length);
    for (const c of CHANGES) {
      expect(xml, c.id).toContain(`<guid isPermaLink="false">pegproof-${c.id}</guid>`);
      expect(xml, c.id).toContain(`<pubDate>${new Date(`${c.date}T00:00:00Z`).toUTCString()}</pubDate>`);
    }
    expect(xml).toContain(`<lastBuildDate>${new Date(`${CHANGES[0]!.date}T00:00:00Z`).toUTCString()}</lastBuildDate>`);
  });

  it('links each item to its own source, or to its anchor on /changes, and escapes text', () => {
    const items: Change[] = [
      { date: '2026-01-03', id: '2026-01-03-a', title: 'A & B <c>', text: 'x', link: 'https://github.com/x/y/releases/tag/v1' },
      { date: '2026-01-02', id: '2026-01-02-b', title: 'B', text: 'y', link: '/docs' },
      { date: '2026-01-01', id: '2026-01-01-c', title: 'C', text: 'z' },
    ];
    const xml = changesRss(items, 'https://pegproof.com');
    expect(xml).toContain('<title>A &amp; B &lt;c&gt;</title>');
    expect(xml).toContain('<link>https://github.com/x/y/releases/tag/v1</link>');
    expect(xml).toContain('<link>https://pegproof.com/docs</link>');
    expect(xml).toContain('<link>https://pegproof.com/changes#2026-01-01-c</link>');
  });
});

describe('where the feed is announced', () => {
  it('every page names the feed in its head and links the page from its footer', () => {
    const html = renderLayout('t', '<p>x</p>', {});
    expect(html).toContain('<link rel="alternate" type="application/rss+xml" title="pegproof: what\'s new" href="/changes.xml">');
    expect(html).toContain('<a href="/status">Status</a><a href="/changes">What\'s new</a>');
  });

  it('the sitemap and llms.txt list it', () => {
    expect(sitemapXml()).toContain('<loc>https://pegproof.com/changes</loc>');
    expect(llmsTxt()).toContain('[What\'s new](https://pegproof.com/changes)');
  });
});
