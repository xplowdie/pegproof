/** `/methodology`: METHODOLOGY.md rendered once per isolate. Static: no D1 read. */
import { METHODOLOGY_MD } from '../methodology.gen.js';
import { headingContents, renderLayout } from './layout.js';
import { renderMarkdown } from './markdown.js';

/** The page in four sentences, each a statement of the section it links (the full texts are rewritten after launch). */
const IN_SHORT = `<p class="in-short">Every figure is derived from on-chain state that anyone can re-read; none comes from a private feed or an issuer API (<a href="#what-is-observed">What is observed</a>). About once an hour, each token&#39;s whole mint and burn history is added up and compared with its supply (<a href="#full-history-reconciliation">Full-history reconciliation</a>). Every issuer is asked the same five questions about who controls its tokens, each answer naming the contract, block or document it comes from (<a href="#who-controls-the-five-questions">Who controls</a>). It does not verify backing and is not financial advice, and every token page shows the calls behind its figures (<a href="#what-this-project-does-not-claim">What this project does not claim</a>, <a href="#verifying-independently">Verifying independently</a>).</p>`;

const MARKDOWN = renderMarkdown(METHODOLOGY_MD);
const FIRST_SECTION = MARKDOWN.indexOf('<h2');
const BODY = `${MARKDOWN.slice(0, FIRST_SECTION)}${IN_SHORT}\n${MARKDOWN.slice(FIRST_SECTION)}`;
const CONTENTS = headingContents(BODY);

export function renderMethodologyPage(): string {
  return renderLayout('pegproof — methodology', BODY, { reading: true, contents: CONTENTS, current: '/methodology' });
}
