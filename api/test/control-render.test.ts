import { describe, it, expect } from 'vitest';
import { CONTROL_LEGEND_HTML, renderControlLegend, renderControlMark, renderRosette, renderSliceCell, renderSliceShort, type Slice } from '../src/render/control.js';
import * as control from '../src/render/control.js';
import { MARK_WORDS, QUESTIONS, type Mark } from '../src/control.js';
import { PAGE_CSS } from '../src/render/styles.js';

const MARKS: Mark[] = ['orange', 'grey', 'grey', 'open', 'green'];
const slices: Slice[] = QUESTIONS.map((q, i) => ({ question: q.id, mark: MARKS[i]!, text: `answer ${i}`, summary: `short answer ${i}`, short: `Label ${i}`, sources: [] }));
const SOURCE = { url: 'https://etherscan.io/address/0x1', read_on: '2026-11-09', chain_id: 1, contract: '0x' + 'c'.repeat(40), block: 21_000_000 };

describe('the rosette', () => {
  it('five slices in the spec colours, outlined so its shape holds on the page', () => {
    const svg = renderRosette(slices, 44);
    expect(svg.match(/<path\b/g)!.length).toBe(5);
    expect(svg).not.toContain('fill="');
    expect(svg).toContain('style="fill:var(--onekey)"');
    expect(svg).toContain('style="fill:var(--open)"');
    expect(svg).toContain('style="fill:var(--match)"');
    expect(svg).toContain('style="fill:var(--rosette)"');
    expect(svg).toContain('<circle r="47" class="rose-ring"/>');
    expect(PAGE_CSS).toContain('.rose-ring { fill: none; stroke: var(--notread); stroke-width: 1.5; }');
    expect(PAGE_CSS).not.toContain('--rose-grey');
    expect(svg).toContain('width="44" height="44"');
    expect(renderRosette(slices, 60)).toContain('width="60" height="60"');
  });

  it('pointing at a slice names its question and its short answer; the others fade only where there is a pointer', () => {
    const svg = renderRosette(slices, 44);
    expect(svg).toContain('style="fill:var(--onekey)"><title>Who can create tokens? Label 0</title></path>');
    expect(svg).toContain('<title>Does supply match history? Label 4</title>');
    // A question with no answer yet still names itself.
    expect(renderRosette(slices.slice(0, 1), 44)).toContain('<title>Can the contract be changed? Not read yet</title>');
    expect(PAGE_CSS).toContain('@media (hover: hover) { .rose:hover path { opacity: .3; } .rose:hover path:hover { opacity: 1; } }');
  });

  it('the label names every question and its state in words', () => {
    const label = /aria-label="([^"]+)"/.exec(renderRosette(slices, 44))![1]!;
    expect(label).toBe(
      'Who can create tokens? one key; Can the contract be changed? not read yet; Can tokens be frozen or taken? not read yet; Who sets the multiplier? open question; Does supply match history? matches'
    );
  });
});

describe('control marks', () => {
  it('a shape per state; open and red carry the status glyph; no class contains "red"', () => {
    expect(renderControlMark('green')).toBe('<span class="cm cm-diamond" aria-hidden="true"></span>');
    expect(renderControlMark('orange')).toBe('<span class="cm cm-dot" aria-hidden="true"></span>');
    expect(renderControlMark('grey')).toBe('<span class="cm cm-ring" aria-hidden="true"></span>');
    expect(renderControlMark('open')).toContain('class="cm cm-open"');
    expect(renderControlMark('open')).toContain('>?<');
    expect(renderControlMark('red')).toContain('class="cm cm-differs"');
    expect(renderControlMark('red')).toContain('>≠<');
    for (const m of Object.keys(MARK_WORDS) as Mark[]) expect(renderControlMark(m)).not.toMatch(/class="[^"]*red/);
  });
});

describe('the answer disclosure', () => {
  it('the short label opens to the sentence and its sources', () => {
    const html = renderSliceCell({ ...slices[0]!, sources: [SOURCE] });
    expect(html).toMatch(/^<details class="ans"><summary><span class="cm cm-dot" aria-hidden="true"><\/span><span class="ans-short">Label 0<\/span><span class="sr">: one key<\/span><\/summary><div class="ans-body"><p>answer 0<\/p><p class="ans-src">/);
    expect(html).toContain('href="https://etherscan.io/address/0x1"');
    expect(html).toContain(', read 2026-11-09');
    expect(renderSliceCell(slices[0]!, true)).toContain('<p>short answer 0</p>');
    expect(renderSliceCell(slices[0]!)).not.toContain('ans-src');
  });

  it('a red answer carries no class containing "red"', () => {
    expect(renderSliceCell({ ...slices[0]!, mark: 'red' })).not.toMatch(/class="[^"]*red/);
  });

  it('a grey answer that only says what is missing is not a disclosure, and says it once', () => {
    const html = renderSliceCell({ question: 'change', mark: 'grey', text: 'not read yet', summary: 'not read yet', short: 'Not read yet', sources: [] });
    expect(html).toBe('<div class="ans"><span class="cm cm-ring" aria-hidden="true"></span><span class="ans-short">Not read yet</span></div>');
  });

  it('a text with < and & is escaped', () => {
    expect(renderSliceCell({ ...slices[0]!, text: 'a <b> & c', short: 'x & y' })).toContain('a &lt;b&gt; &amp; c');
  });

  it('the stock grid uses the same disclosure; an empty cell is a dash', () => {
    expect(renderSliceShort(slices[0]!)).toBe(renderSliceCell(slices[0]!, true));
    expect(renderSliceShort(null)).toBe('<span class="muted">—</span>');
  });

  it('no ⓘ any more', () => {
    expect('renderInfo' in control).toBe(false);
    expect(PAGE_CSS).not.toContain('.info {');
  });

  it('on a touch screen the summary is a 44 px target', () => {
    expect(PAGE_CSS).toContain('@media (pointer: coarse) { .ans > summary, .ck > summary, .version details > summary { min-height: 44px; } }');
  });
});

describe('the legend', () => {
  it('all five marks in words', () => {
    for (const m of Object.keys(MARK_WORDS) as Mark[]) {
      expect(CONTROL_LEGEND_HTML).toContain(renderControlMark(m));
      expect(CONTROL_LEGEND_HTML).toContain(MARK_WORDS[m]);
    }
  });
  it('only the marks in use', () => {
    const html = renderControlLegend(['orange', 'grey']);
    expect(html).toContain(MARK_WORDS.orange);
    expect(html).not.toContain(MARK_WORDS.green);
  });
});

describe('fix pass: layout that only a browser shows', () => {
  it('a scroll box positions its screen-reader text, so it cannot widen the page', () => {
    expect(PAGE_CSS).toMatch(/\.table-scroll \{[^}]*position: relative;/);
  });
  it('a short answer never wraps inside its words', () => {
    expect(PAGE_CSS).toMatch(/\.ans-short \{[^}]*white-space: nowrap;/);
  });
  it('a key figure never breaks inside a number; the token figures stack above the chart', () => {
    expect(PAGE_CSS).toMatch(/\.tile-fig \{[^}]*overflow-wrap: normal;/);
    expect(PAGE_CSS).toContain('.token-grid { display: grid; grid-template-columns: minmax(0, 1fr);');
  });
  it('pills and address lists are 44 px targets on touch too', () => {
    expect(PAGE_CSS).toContain('@media (pointer: coarse) { .ans > summary, .ck > summary, .version details > summary { min-height: 44px; } }');
  });
});

describe('an answer carries its record of use', () => {
  const NOW = new Date('2026-11-18T20:00:00.000Z');
  const base: Slice = { question: 'freeze', mark: 'orange', text: 'Pause every token: one key.', summary: 'One key can pause', short: 'One key', sources: [] };
  const uses = [
    { status: 'adds' as const, text: 'Paused every token: once, on 30 June 2026, for 69 seconds.', stamp: { block: 117_602_293, time: '2026-11-18T19:50:00.000Z' }, detail: null },
    { status: 'adds' as const, text: 'Blocked 178 addresses since 21 May 2026, 175 still blocked; last on 2 November 2026.', stamp: { block: 117_602_293, time: '2026-11-18T19:50:00.000Z' }, detail: '<details class="ans-more"><summary>The 175 blocked addresses</summary><ul><li>x</li></ul></details>' },
    { status: 'unchecked' as const, text: 'Burns from other accounts: 1, not classified yet.', stamp: null, detail: null },
  ];

  it('lists each use with the block it was read at, inside the answer', () => {
    const html = control.renderSliceCell({ ...base, uses }, false, NOW);
    expect(html).toMatch(/<div class="ans-body"><p>Pause every token: one key.<\/p><ul class="ans-uses"><li>Paused every token: once, on 30 June 2026, for 69 seconds.<p class="proof">/);
    expect(html).toContain('read at block 117,602,293, 10 min ago');
    expect(html).toContain('<details class="ans-more"><summary>The 175 blocked addresses</summary>');
    expect(html).toContain('<li><span class="st st-unchecked st-20" aria-hidden="true"></span> Burns from other accounts: 1, not classified yet.</li>');
    expect(html).not.toContain('·');
    expect(html).not.toMatch(/class="[^"]*red/);
  });

  it("a line's own page is linked under it, outside a table cell", () => {
    const paged = [{ status: 'adds' as const, text: 'Blocked 178 addresses since 21 May 2026, 175 still blocked.', stamp: null, detail: '<p class="ans-more"><a href="/robinhood/blocked">The 175 blocked addresses</a></p>' }];
    expect(control.renderSliceCell({ ...base, uses: paged }, false, NOW)).toContain('<p class="ans-more"><a href="/robinhood/blocked">The 175 blocked addresses</a></p>');
    expect(control.renderSliceCell({ ...base, uses: paged }, true, NOW)).not.toContain('/robinhood/blocked');
  });

  it('a table cell keeps the lines but not the long list of addresses', () => {
    const html = control.renderSliceCell({ ...base, uses }, true, NOW);
    expect(html).toContain('<ul class="ans-uses">');
    expect(html).not.toContain('ans-more');
  });

  it('an answer without uses renders as before', () => {
    expect(control.renderSliceCell(base, false, NOW)).not.toContain('ans-uses');
    expect(PAGE_CSS).toContain('.ans-uses {');
  });
});

describe('who has power: a role-holding proxy', () => {
  it('reads "contract, code replaceable by one key" when its upgrader is one key', async () => {
    const { renderIssuerAnswers } = await import('../src/render/issuer-answers.js');
    const { ISSUER_FACTS } = await import('../src/curated.gen.js');
    const facts = structuredClone(ISSUER_FACTS.find((f) => f.issuer === 'robinhood')!);
    const proxy = { address: '0x13643b89b19245201b29d556edde5cf18f749c08', chain_id: 4663, role: 'MINTER_ROLE', kind: 'unknown' as const, threshold: null, delay_s: null, upgrader: { address: '0xe114ba87ce4a236ab526a198a7db07edc71e721e', kind: 'eoa' as const, admin: null } };
    facts.answers!.create.holders = [proxy];
    const html = renderIssuerAnswers({ id: 'robinhood', name: 'Robinhood', where: '', page: '/robinhood', value: null, slices: null }, facts, [], '');
    const row = html.slice(html.indexOf('0x1364…9c08'));
    expect(row.slice(0, row.indexOf('</tr>'))).toContain('contract, code replaceable by one key');
    const plain = structuredClone(facts);
    for (const a of Object.values(plain.answers!)) a.holders = a.holders.map(({ upgrader: _, ...h }) => h);
    expect(renderIssuerAnswers({ id: 'robinhood', name: 'Robinhood', where: '', page: '/robinhood', value: null, slices: null }, plain, [], '')).not.toContain('code replaceable');
  });
});
