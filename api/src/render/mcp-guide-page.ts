/**
 * /docs/mcp: the MCP server for a person adding it to an assistant. It is the documentation URL a
 * connector directory asks for (what it is for, how to add it, example requests, what to do when a
 * call is refused, privacy and support). The claude.ai steps use claude.ai's own button names
 * (claude.com/docs/connectors/custom/add-unlisted). test/mcp-guide.test.ts keeps the tool list and the
 * examples equal to the listed tools (tools.ts toolsFor) and the limit equal to wrangler.jsonc's.
 */
import { escapeHtml, headingContents, renderLayout } from './layout.js';
import { DEFAULT_ORIGIN, DOCUMENTED_DECIMALS } from './format.js';
import { MCP_RATE_LIMIT_PER_MINUTE } from './privacy-page.js';
import { REGISTRY } from '../registry.gen.js';
import { toolsFor } from '../mcp/tools.js';

const SERVER_URL = `${DEFAULT_ORIGIN}/mcp`;

/** One example per tool, as a person would ask it; the assistant picks the tool. */
const ASKS: readonly { ask: string; tool: string; back?: string }[] = [
  {
    ask: "Is 0x49eeCfEDd1c9a96E645fe745c1A422D17489cE41 one of Robinhood's stock tokens?",
    tool: 'check_address',
    back: "a catalogued look-alike of TSLA, with the address in Robinhood's list next to it",
  },
  {
    ask: "What is the contract address of Robinhood's Tesla token?",
    tool: 'find_token',
    back: "Robinhood's TSLA on Robinhood Chain, the look-alikes pegproof knows of, then every other issuer's token of the same stock, chain by chain (Coinbase on Base, Ondo, xStocks and bStocks)",
  },
  {
    ask: 'Which issuers list the address 0x322f0929c4625ed5bad873c95208d54e1c003b2d?',
    tool: 'list_address_issuers',
    back: 'one match per list and chain, with where the list comes from and the day it was read',
  },
  { ask: "What is the supply of Robinhood's NVDA token now, and how many supply events did it have in the last 24 hours?", tool: 'get_token_summary' },
  { ask: "Show the last five supply events of Robinhood's NVDA token.", tool: 'list_token_events' },
  {
    ask: "What was the supply of Robinhood's TSLA token at Robinhood Chain block 100000000?",
    tool: 'get_token_snapshot',
    back: 'the newest snapshot at or before that block',
  },
  { ask: "Has pegproof recorded any integrity incidents on Robinhood's stock tokens lately?", tool: 'list_incidents' },
  {
    ask: "Who can freeze xStocks' tokens on Solana, and has that key been used in the last 24 hours?",
    tool: 'get_solana_powers',
    back: "each power's key for xStocks and Ondo, how many tokens it covers, and its uses in the last 24 hours",
  },
  {
    ask: "Who can freeze or move holders' tokens of xStocks' Tesla token on Solana?",
    tool: 'get_solana_token',
    back: "find_token gives TSLAx's mint, then xStocks' TSLAx: who holds each power, the supply, the multiplier in force and the last uses, each with its transaction",
  },
];

/** A tool's arguments from its input schema, required ones first and marked. */
function argumentsOf(schema: Record<string, unknown>): string {
  const names = Object.keys((schema.properties as Record<string, unknown> | undefined) ?? {});
  const required = new Set((schema.required as string[] | undefined) ?? []);
  if (names.length === 0) return 'nothing';
  return names
    .sort((a, b) => Number(required.has(b)) - Number(required.has(a)))
    .map((n) => `<code>${escapeHtml(n)}</code>${required.has(n) ? '' : ' (optional)'}`)
    .join(', ');
}

export function renderMcpGuidePage(solana = false): string {
  const listed = toolsFor(solana);
  const tools = listed.map((t) => `<tr><td><code>${t.name}</code></td><td>${escapeHtml(t.title)}</td><td>${argumentsOf(t.inputSchema)}</td></tr>`).join('\n');
  const asks = ASKS.filter((a) => listed.some((t) => t.name === a.tool)).map(
    (a) => `<li class="ask"><q>${escapeHtml(a.ask)}</q> uses <code>${a.tool}</code>${a.back ? `: ${escapeHtml(a.back)}` : ''}.</li>`
  ).join('\n');
  const body = `<h1>Use pegproof from an AI assistant</h1>
<p>pegproof&#39;s MCP server lets an assistant such as Claude check stock tokens on-chain: whether a contract address is in an issuer&#39;s published list or is a known look-alike, the contract address for a ticker or company name, ${solana ? 'who can mint, freeze, pause or move xStocks&#39; and Ondo&#39;s tokens on Solana and what those keys did, ' : ''}and the supply, supply events and past state of Robinhood&#39;s ${REGISTRY.length} Stock Tokens on Robinhood Chain. Every tool only reads: none signs, sends or moves anything, and none asks for a wallet. It is free, with no account and no key. It states what the chain shows; it is not advice.</p>

<h2 id="add">Add it</h2>
<p>Server URL: <code>${SERVER_URL}</code>. Transport: Streamable HTTP. No sign-in.</p>
<p>pegproof is listed in Claude&#39;s connector directory: <a href="https://claude.ai/directory/connectors/pegproof">claude.ai/directory/connectors/pegproof</a>. The steps below add it by its URL instead, in Claude or in any other client.</p>
<h3>Claude on the web</h3>
<ol>
<li>Open <a href="https://claude.ai/customize/connectors">claude.ai/customize/connectors</a>.</li>
<li>Select <strong>Add</strong>, then <strong>Add custom connector</strong>.</li>
<li>Name it <code>pegproof</code>, paste the server URL, then click <strong>Continue</strong>.</li>
<li>For authentication choose <strong>No sign-in</strong>, then click <strong>Add</strong>.</li>
</ol>
<p>On a Team or Enterprise plan, an Owner adds it for the organization under Organization settings, Connectors. The Free plan allows one custom connector.</p>
<h3>Claude Code</h3>
<pre><code>claude mcp add --transport http pegproof ${SERVER_URL}</code></pre>
<p><code>claude mcp get pegproof</code> then shows whether it connected.</p>
<h3>Any other MCP client</h3>
<p>Add a remote server with the URL above, the Streamable HTTP transport and no authentication. The server keeps no session state and answers in JSON; <a href="/.well-known/mcp.json">its server card</a> lists the tools.</p>

<h2 id="examples">Things to ask</h2>
<p>Ask in your own words; the assistant picks the tool. One request per tool:</p>
<ul class="asks">
${asks}
</ul>
<p>Amounts are raw on-chain units with ${DOCUMENTED_DECIMALS} decimals: 1${'0'.repeat(DOCUMENTED_DECIMALS)} is one token. The multiplier uses the same scale.</p>

<h2 id="tools">The tools</h2>
<div class="table-scroll">
<table>
<thead><tr><th>Tool</th><th>What it answers</th><th>What to pass</th></tr></thead>
<tbody>
${tools}
</tbody>
</table>
</div>
<p>Each tool&#39;s full description and input schema come with the server&#39;s tool list; the same data as JSON routes is in <a href="/docs">the API docs</a>.</p>

<h2 id="limits">Limits, and what to do when a call is refused</h2>
<ul>
<li><strong>What is covered.</strong> Supply, supply events, incidents and past state cover Robinhood&#39;s ${REGISTRY.length} Stock Tokens on Robinhood Chain. For Coinbase on Base, and Ondo and xStocks on Ethereum and BNB Chain, pegproof says which published lists include an address (<code>list_address_issuers</code>) and does not check their supply.</li>
<li><strong>How recent.</strong> The supply, event, incident and snapshot answers say the block they are as of (<code>ledger_as_of_block</code>, and <code>state_as_of_block</code> for one token&#39;s figures); <code>check_address</code> and <code>list_address_issuers</code> say when each list was read. The assistant can quote both.</li>
<li><strong>Too many requests.</strong> Above ${MCP_RATE_LIMIT_PER_MINUTE} requests a minute from one address the server answers <code>429</code> with a <code>Retry-After</code> header: wait that many seconds and ask again.</li>
<li><strong>Stopped for a while.</strong> During maintenance or heavy load every call answers <code>503</code>, also with <code>Retry-After</code>. <a href="/status">The status page</a> shows how the collector has run.</li>
<li><strong>An error answer.</strong> A tool that cannot answer says why: an address that is not <code>0x</code> followed by 40 hex digits, an unknown ticker (ask <code>find_token</code> with the company name), or an error of ours.</li>
<li><strong>The connector does not connect.</strong> Check that the URL is exactly <code>${SERVER_URL}</code> and that it was added with <strong>No sign-in</strong>. Authentication settings cannot be changed after adding: remove the connector and add it again.</li>
</ul>

<h2 id="privacy">Privacy and support</h2>
<p>pegproof counts tool use per day and keeps nothing you send to the tools: <a href="/privacy">what is kept</a>. Questions and problems: <a href="mailto:hello@pegproof.com">hello@pegproof.com</a>. The code is open: <a href="https://github.com/xplowdie/pegproof">github.com/xplowdie/pegproof</a>.</p>`;
  return renderLayout('pegproof — MCP server guide', body, { reading: true, contents: headingContents(body), current: '/docs' });
}
