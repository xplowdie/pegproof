/** `/methodology`: METHODOLOGY.md rendered once per isolate. Static: no D1 read. */
import { METHODOLOGY_MD } from '../methodology.gen.js';
import { renderLayout } from './layout.js';
import { renderMarkdown } from './markdown.js';

const BODY = renderMarkdown(METHODOLOGY_MD);

export function renderMethodologyPage(): string {
  return renderLayout('pegproof — methodology', BODY, { reading: true });
}
