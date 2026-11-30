import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import { budgetDb } from './helpers/d1-budget.js';
import app from '../src/index.js';
import { renderMarkdown, slugify } from '../src/render/markdown.js';
import { METHODOLOGY_MD } from '../src/methodology.gen.js';

describe('renderMarkdown', () => {
  it('headings carry stable ids', () => {
    expect(renderMarkdown('## Status, in three independent axes')).toBe('<h2 id="status-in-three-independent-axes">Status, in three independent axes</h2>');
    expect(slugify('Review and incidents')).toBe('review-and-incidents');
  });

  it('joins a paragraph and renders inline code and bold, never bold inside code', () => {
    expect(renderMarkdown('A **bold** word and `x**y**`\ncontinued.')).toBe('<p>A <strong>bold</strong> word and <code>x**y**</code> continued.</p>');
  });

  it('bold may wrap code spans', () => {
    expect(renderMarkdown('**`a` / `b`** — c')).toBe('<p><strong><code>a</code> / <code>b</code></strong> — c</p>');
  });

  it('escapes HTML everywhere', () => {
    expect(renderMarkdown('<script>alert(1)</script> & `<b>`')).toBe('<p>&lt;script&gt;alert(1)&lt;/script&gt; &amp; <code>&lt;b&gt;</code></p>');
  });

  it('renders lists with indented continuation lines', () => {
    expect(renderMarkdown('- one\n  more\n- two')).toBe('<ul><li>one more</li><li>two</li></ul>');
    expect(renderMarkdown('1. **a** first\n   tail\n2. second')).toBe('<ol><li><strong>a</strong> first tail</li><li>second</li></ol>');
  });

  it('renders a pipe table, skipping the separator row', () => {
    expect(renderMarkdown('| kind | meaning |\n|---|---|\n| `mint` | created |')).toBe(
      '<div class="table-scroll"><table><thead><tr><th>kind</th><th>meaning</th></tr></thead><tbody><tr><td><code>mint</code></td><td>created</td></tr></tbody></table></div>'
    );
  });

  describe('links', () => {
    it('renders an https link and a site-relative link', () => {
      expect(renderMarkdown('see [the docs](/docs#x) and [spec](https://example.org/a?b=1&c=2)')).toBe(
        '<p>see <a href="/docs#x">the docs</a> and <a href="https://example.org/a?b=1&amp;c=2">spec</a></p>'
      );
    });

    it('never renders a javascript: or data: URL as a live link, in any casing or with leading blanks', () => {
      for (const url of ['javascript:alert(1)', 'JavaScript:alert(1)', ' javascript:alert(1)', 'data:text/html,x', 'vbscript:x', '//evil.example/x', '/\\evil.com', '/\\/evil.com']) {
        const html = renderMarkdown(`[click](${url})`);
        expect(html).not.toContain('<a');
        expect(html).not.toContain('href');
        expect(html).toContain('click');
      }
    });

    it('escapes link text and URL, so neither can open a tag or leave the attribute', () => {
      const html = renderMarkdown('[<img src=x onerror=alert(1)>](https://example.org/"onmouseover="alert(1))');
      expect(html).not.toContain('<img');
      expect(html).not.toMatch(/href="[^"]*"[^>]*onmouseover/);
      expect(html).toContain('&lt;img');
      expect(html).toContain('&quot;');
    });

    it('does not format inside link text beyond bold and code', () => {
      expect(renderMarkdown('[`a` **b**](/x)')).toBe('<p><a href="/x"><code>a</code> <strong>b</strong></a></p>');
    });
  });

  describe('inline structure', () => {
    /** Every opened tag closes in order, and no attribute value contains tag text. */
    function expectWellNested(html: string): void {
      const stack: string[] = [];
      for (const m of html.matchAll(/<(\/?)([a-z]+)((?:[^>"]|"[^"]*")*)>/g)) {
        if (m[1] === '/') expect(stack.pop()).toBe(m[2]);
        else stack.push(m[2]);
        expect(m[3]).not.toMatch(/<\/?(strong|code|a)\b/);
      }
      expect(stack).toEqual([]);
    }

    it('keeps tags nested when bold and links overlap', () => {
      for (const probe of ['**[a](/b**)**', '[**a](/b)**', '[a **b](/c) d**']) {
        const html = renderMarkdown(probe);
        expectWellNested(html);
        expect(html).not.toMatch(/href="[^"]*<\//);
      }
      expect(renderMarkdown('**[a](/b)**')).toBe('<p><strong><a href="/b">a</a></strong></p>');
    });

    it('a URL with parentheses is either a safe link or inert text with no stray parenthesis', () => {
      expect(renderMarkdown('[x](javascript:alert(1))')).toBe('<p>x</p>');
      expect(renderMarkdown('[x](/a_(b))')).toBe('<p><a href="/a_(b)">x</a></p>');
    });

    it('a code span inside a link URL is not a link and puts no tag text in an attribute', () => {
      for (const probe of ['[x](/`a`)', '[x](/`a"b`)']) {
        const html = renderMarkdown(probe);
        expectWellNested(html);
        expect(html).not.toContain('<a ');
        expect(html).not.toContain('href');
        expect(html).toContain('<code>');
      }
    });

    it('doubly nested parentheses in a javascript: URL stay inert', () => {
      const html = renderMarkdown('[x](javascript:alert((1)))');
      expect(html).not.toContain('<a');
      expect(html).not.toContain('href');
    });

    it('input cannot forge a slot marker', () => {
      expect(renderMarkdown('a \u00000\u0000 b `c`')).toBe('<p>a 0 b <code>c</code></p>');
      expect(renderMarkdown('[x](/y) \u00010\u0001')).toBe('<p><a href="/y">x</a> 0</p>');
    });

    it('a pipe inside a code span does not split a table cell', () => {
      expect(renderMarkdown('| a | b |\n|---|---|\n| `x | y` | z |')).toBe(
        '<div class="table-scroll"><table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td><code>x | y</code></td><td>z</td></tr></tbody></table></div>'
      );
    });
  });

  it('leaves no Markdown syntax behind in the real METHODOLOGY.md', () => {
    const html = renderMarkdown(METHODOLOGY_MD);
    expect(html).not.toMatch(/\*\*|\|---|`|^#/m);
    for (const id of ['full-history-reconciliation', 'daily-series', 'closing-incidents', 'status-in-three-independent-axes', 'prices']) {
      expect(html).toContain(`id="${id}"`);
    }
  });
});

describe('GET /methodology', () => {
  it('serves the rendered methodology with no D1 read', async () => {
    const { proxy, counts } = budgetDb(env.DB);
    const res = await app.fetch(new Request('https://x/methodology'), { ...env, DB: proxy });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=3600');
    const html = await res.text();
    expect(html).toContain('<h1 id="methodology">Methodology</h1>');
    expect(html).toContain('<main id="main" class="reading">');
    expect(counts.statements).toBe(0);
  });

  it('points to the chain, not to source the reader cannot open, and says how incidents are closed', async () => {
    const html = await (await app.fetch(new Request('https://x/methodology'), env)).text();
    expect(html).toContain('verifiable against Robinhood Chain itself');
    expect(html).not.toMatch(/this repository|collector\/scripts|harness|blocks release|operator tool|review-and-incidents/);
    expect(html).toContain('<h2 id="closing-incidents">Closing incidents</h2>');
    expect(html).toContain('An R0 divergence is never closed automatically: it is closed only with a written reason, recorded with the closure.');
    expect(html).toContain('A <code>rebaseline</code> closes when the token&#39;s next balance snapshot starts a fresh baseline');
    expect(html).toContain('The original detection record is never deleted or edited.');
    // both emission addresses, with the block the mints moved at
    expect(html).toContain('<code>0xc5844fc781aefad2f2d9f8a8f0459eac8d50e616</code>, which receives them from block 92,178,167');
    expect(html).not.toMatch(/ui multiplier|split multiplier/i);
    // supply moves only by minting and burning; issuance and redemption are transfers
    expect(html).toContain('only minting and burning do');
    expect(html).not.toContain('only issuance and redemption do');
  });

  it('says where the token list comes from and what the look-alike list cannot promise', async () => {
    const html = await (await app.fetch(new Request('https://x/methodology'), env)).text();
    expect(html).toContain('<h2 id="registry-and-look-alikes">Registry and look-alikes</h2>');
    expect(html).toContain('eth_getCode');
    expect(html).toContain('does not mean none exists');
    expect(html).toContain('<h3 id="flags">Flags</h3>');
    for (const f of ['collector_error', 'r0a_divergence', 'r0b_divergence', 'rebaseline']) expect(html).toContain(`<code>${f}</code>`);
  });

  it('the methodology opens plainly and does not discuss its own vocabulary or ask for trust', () => {
    expect(METHODOLOGY_MD).toContain('How pegproof produces its numbers, and what it does not claim.');
    expect(METHODOLOGY_MD).not.toMatch(/just as importantly|trust|vocabulary|suspicious|fraudulent/i);
    expect(METHODOLOGY_MD).toContain('They report what was observed, not who did it: an "unexplained" event is one this project cannot yet account for.');
  });
});

describe('folds, in the form GitHub also renders', () => {
  it('a <details> block with its <summary> line becomes a fold, its markdown rendered inside', () => {
    const html = renderMarkdown('Before.\n\n<details>\n<summary>The details</summary>\n\nText with **bold**.\n\n### Inner\n\n- a\n- b\n\n</details>\n\nAfter.');
    expect(html).toBe(
      '<p>Before.</p>\n<details class="fold"><summary class="fold-h">The details</summary>\n<div class="fold-body">\n<p>Text with <strong>bold</strong>.</p>\n<h3 id="inner">Inner</h3>\n<ul><li>a</li><li>b</li></ul>\n</div></details>\n<p>After.</p>'
    );
  });

  it('only that exact form: other tags stay escaped text, a stray closing tag is text, an unclosed fold is closed', () => {
    expect(renderMarkdown('<details open>\n<summary>x</summary>')).toBe('<p>&lt;details open&gt; &lt;summary&gt;x&lt;/summary&gt;</p>');
    expect(renderMarkdown('</details>')).toBe('<p>&lt;/details&gt;</p>');
    expect(renderMarkdown('<details>\n<summary>A <b>b</b></summary>\n\nx')).toBe('<details class="fold"><summary class="fold-h">A &lt;b&gt;b&lt;/b&gt;</summary>\n<div class="fold-body">\n<p>x</p>\n</div></details>');
  });
});
