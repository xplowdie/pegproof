import { describe, expect, it } from 'vitest';
import { PAGE_CSS } from '../src/render/styles.js';
import { PILL_STATUS, renderGlyph, renderProofStamp, renderStatus, STATUS_GLYPH, STATUS_WORD, type Status } from '../src/render/status.js';

const NOW = new Date('2026-11-17T12:00:00.000Z');
const ALL: Status[] = ['adds', 'differs', 'open', 'unchecked'];

describe('the status language', () => {
  it('one glyph and one word per state', () => {
    expect(STATUS_GLYPH).toEqual({ adds: '=', differs: '≠', open: '?', unchecked: '' });
    expect(STATUS_WORD).toEqual({ adds: 'Adds up', differs: 'Differs', open: 'Open question', unchecked: 'Not checked yet' });
    expect(PILL_STATUS).toEqual({ green: 'adds', red: 'differs', open: 'open', grey: 'unchecked' });
  });

  it('not checked yet is an empty dashed square, never a dash that reads as minus between figures', () => {
    expect(PAGE_CSS).not.toMatch(/content: '[–-]'/);
    expect(PAGE_CSS).toContain(".token-main .verdict.st-unchecked .verdict-line::before { content: ''; border: 1px dashed var(--muted);");
  });

  it('a glyph is decorative; its size is a class', () => {
    expect(renderGlyph('differs')).toBe('<span class="st st-differs st-20" aria-hidden="true">≠</span>');
    expect(renderGlyph('adds', 44)).toBe('<span class="st st-adds st-44" aria-hidden="true">=</span>');
  });

  it('a status line carries the glyph and the words, escaped', () => {
    expect(renderStatus('unchecked')).toBe('<span class="st-line st-unchecked"><span class="st st-unchecked st-20" aria-hidden="true"></span><span>Not checked yet</span></span>');
    expect(renderStatus('open', 'Asked <Ondo>')).toContain('<span>Asked &lt;Ondo&gt;</span>');
  });

  it('not checked yet is drawn dashed; the other states sit on their tints', () => {
    expect(PAGE_CSS).toMatch(/\.st-unchecked \{[^}]*border: 1px dashed var\(--muted\);/);
    expect(PAGE_CSS).toMatch(/\.st\.st-adds \{[^}]*background: var\(--match-tint\); color: var\(--match-text\);/);
    expect(PAGE_CSS).toMatch(/\.st\.st-differs \{[^}]*background: var\(--differs-tint\); color: var\(--differs\);/);
    expect(PAGE_CSS).toMatch(/\.st\.st-open \{[^}]*background: var\(--open-tint\); color: var\(--open\);/);
  });

  it('no state class contains "red"', () => {
    for (const s of ALL) expect(renderStatus(s) + renderGlyph(s, 30)).not.toMatch(/class="[^"]*red/);
  });
});

describe('proof stamps', () => {
  it('read at a block, with its age', () => {
    expect(renderProofStamp(116_453_626, new Date(NOW.getTime() - 2 * 60_000).toISOString(), NOW)).toBe(
      '<p class="proof"><span class="proof-bars" aria-hidden="true"></span>read at block 116,453,626, 2 min ago</p>'
    );
  });

  it('without a time, the block alone; another verb when asked', () => {
    expect(renderProofStamp(116_453_626, null, NOW)).toBe('<p class="proof"><span class="proof-bars" aria-hidden="true"></span>read at block 116,453,626</p>');
    expect(renderProofStamp(5, null, NOW, 'compared at')).toContain('compared at block 5');
  });

  it('the proof colour appears only on proof stamps, the brand colour only on the mark', () => {
    const uses = (token: string) => [...PAGE_CSS.matchAll(new RegExp(`([^{}]+)\\{[^}]*var\\(--${token}\\)`, 'g'))].map((m) => m[1]!.trim());
    expect(uses('proof').length).toBeGreaterThan(0);
    for (const sel of uses('proof')) expect(sel, sel).toMatch(/^(\.proof|\.proof-bars)( |$|,)/);
    expect(uses('brand')).toEqual(['.brand-mark rect']);
  });
});
