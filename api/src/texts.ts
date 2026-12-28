/** Plain texts the routes answer with, apart from index.ts: the Workers runtime takes every export of the entry
 * file for a handler, and `wrangler dev` does not start when one is a string. */
import { CONTACT_EMAIL, SOURCE_URL } from './page.js';

export const ORIGIN = 'https://pegproof.com';

/** RFC 9116. Renew Expires before it passes (the test fails once it has). */
export const SECURITY_TXT = `Contact: mailto:${CONTACT_EMAIL}
Expires: 2027-11-01T00:00:00.000Z
Preferred-Languages: en
Canonical: ${ORIGIN}/.well-known/security.txt
`;

export const GONE_TEXT = `pegproof no longer serves an API, an MCP server or data files. Its findings, with the transactions behind them, are at ${ORIGIN}/ and in FINDINGS.md at ${SOURCE_URL}.\n`;
