import { describe, it, expect } from 'vitest';
import { renderMethodologyPage } from '../src/render/methodology-page.js';
import { QUESTIONS } from '../src/control.js';

describe('How we check: the five questions', () => {
  const html = renderMethodologyPage();

  it('/methodology states the five questions and the rule that a limit counts only if protected', () => {
    expect(html).toContain('id="who-controls-the-five-questions"');
    for (const q of QUESTIONS) expect(html).toContain(q.text);
    expect(html).toContain('A limit, a multisig or a delay counts only if it is protected itself');
    expect(html).toContain('An open question is never red until a check confirms it');
    expect(html).toContain('The colours come from the facts by these rules, never by hand.');
  });

  it('names the chains whose own upgrade path is not read yet', () => {
    expect(html).toContain('Base network upgrade');
    expect(html).toContain('Robinhood Chain');
  });
});
