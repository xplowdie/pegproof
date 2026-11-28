/**
 * /privacy: what pegproof keeps when the site, the API or the MCP server is used. Every sentence was
 * checked against the code (the maintainer approved the text 2026-11-26; "API calls" rewritten 2026-11-27 for
 * everything free, payments.ts): the limiter key (index.ts), the /api/v1/ log line `api_free` (index.ts),
 * the MCP counts (mcp/usage.ts), the theme switch (render/theme.ts). Change a
 * sentence only with the code it describes; test/privacy.test.ts checks what a test can.
 */
import { renderLayout } from './layout.js';

/** PUBLIC_LIMITER's limit per 60 s in wrangler.jsonc (test/privacy.test.ts reads it back). */
export const RATE_LIMIT_PER_MINUTE = 100;
/** MCP_LIMITER's limit per 60 s in wrangler.jsonc, for POST /mcp alone (test/privacy.test.ts reads it back). */
export const MCP_RATE_LIMIT_PER_MINUTE = 600;

export function renderPrivacyPage(): string {
  return renderLayout(
    'pegproof — privacy',
    `<h1>Privacy</h1>
<p>pegproof is free to read and needs no account. This page says what is kept when you use the site, the API or the MCP server.</p>
<p><strong>No account, no cookies, no tracking.</strong> The site sets no cookies and loads no analytics or advertising scripts. The dark-theme switch remembers your choice in your own browser (localStorage); nothing is sent to us.</p>
<p><strong>Your IP address.</strong> pegproof does not store it. Cloudflare, which runs the site, uses it to apply the rate limit (${RATE_LIMIT_PER_MINUTE} requests a minute, ${MCP_RATE_LIMIT_PER_MINUTE} on the MCP server) and to deliver the page.</p>
<p><strong>API calls.</strong> For each request to /api/v1/ pegproof writes one log line: the HTTP status, the path, your User-Agent, and the country and Cloudflare data centre the request came through. pegproof takes no payments.</p>
<p><strong>MCP server.</strong> pegproof counts its use per day: the method, the tool, the client name your MCP client declares, the first part of its User-Agent, how the call ended, and, for a call that failed, why (invalid input, unknown token, or an error of ours). No argument you send and no IP address is kept.</p>
<p><strong>How long.</strong> The daily counts are kept as long as pegproof runs, to show how it is used. Log lines are kept by Cloudflare for its log retention period.</p>
<p><strong>Shared with no one.</strong> pegproof sells nothing and gives no log line and no per-client count to anyone. It may publish totals of its use, such as calls per tool. The only other party is Cloudflare, which runs the site and holds its log lines.</p>
<p><strong>Data about tokens.</strong> Everything pegproof publishes about tokens comes from public blockchains and the issuers' published lists. It contains contract and wallet addresses as they appear on-chain.</p>
<p><strong>Contact.</strong> <a href="mailto:hello@pegproof.com">hello@pegproof.com</a></p>`,
    { reading: true }
  );
}
