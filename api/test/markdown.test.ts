import { describe, it, expect } from 'vitest';
import { renderMarkdown, slugify } from '../src/markdown.js';
import { FINDINGS_MD, METHODOLOGY_MD } from '../src/docs.gen.js';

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

  it('marks a short table cell that starts with a figure, and no other', () => {
    const cells = (row: string) => [...renderMarkdown(`| a | b |\n|---|---|\n${row}`).matchAll(/<td( class="num")?>/g)].map((m) => m[1] !== undefined);
    expect(cells('| $100.58 | +0.325876%, 98.1% |')).toEqual([true, true]);
    expect(cells('| no token | +0.126370%, 54.5% of the September dividend |')).toEqual([false, false]);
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

  it('leaves no Markdown syntax behind in the real METHODOLOGY.md and FINDINGS.md', () => {
    for (const md of [METHODOLOGY_MD, FINDINGS_MD]) expect(renderMarkdown(md)).not.toMatch(/\*\*|\|---|`|^#|\]\(/m);
    expect(renderMarkdown(METHODOLOGY_MD)).toContain('id="full-history-reconciliation"');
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
