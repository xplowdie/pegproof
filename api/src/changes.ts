/**
 * "What's new": dated public changes, newest first, as the /changes page and the /changes.xml RSS
 * feed. Outside readers count each entry as an update with its source, so an entry's id never
 * changes once published, and a new entry goes on top.
 */
import { escapeHtml, headingContents, renderLayout } from './render/layout.js';
import { DEFAULT_ORIGIN } from './render/format.js';

export interface Change {
  /** The UTC day it went live, YYYY-MM-DD. */
  date: string;
  /** Stable: the date, then a short slug. The page anchor and the feed's guid. */
  id: string;
  title: string;
  text: string;
  /** Where to see it: a path on pegproof.com or an absolute URL. Without one, the entry's anchor. */
  link?: string;
}

export const CHANGES: readonly Change[] = [
  {
    // Dated the deploy day (move the date with the deploy if it slips; the id stays).
    date: '2026-12-02',
    id: '2026-12-02-solana-by-stock',
    title: "Each stock's Solana tokens on its page",
    text: "A stock's page now has a section On Solana with its tokens there from Ondo's and xStocks' lists: who holds each power (mint, freeze, pause, move or burn any holder's tokens, change the multiplier) and how that key acts, the supply as read, and the newest use of those keys, each with its transaction. They sit beside the comparison, not in it. find_token returns these tokens too, get_solana_token names the stock a mint tracks, /v1/stock/{ticker} lists them, and a mint pasted in the search box opens its stock's page.",
    link: '/t/TSLA#on-solana',
  },
  {
    // Dated the deploy day (move the date with the deploy if it slips; the id stays).
    date: '2026-12-02',
    id: '2026-12-02-mcp-solana',
    title: 'Two MCP tools for Solana',
    text: "pegproof's MCP server now answers for Solana. get_solana_powers says who holds each power over xStocks' and Ondo's tokens there (mint, freeze, pause, move or burn any holder's tokens, change the multiplier) and what those keys did in the last 24 hours. get_solana_token gives one token's powers, supply, multiplier in force and last uses, by its mint address. Both are free and give the same answers as /v1/solana and /v1/solana/{mint}.",
    link: '/docs/mcp',
  },
  {
    // Dated the deploy day (move the date with the deploy if it slips).
    date: '2026-12-02',
    id: '2026-12-02-solana',
    title: 'Solana: who controls xStocks and Ondo there',
    text: "pegproof now reads the tokenized stocks of xStocks (1,520) and Ondo (484) on Solana. Every 10 minutes it reads each token's account: who can mint, freeze, pause, move any holder's tokens and change the multiplier, and the supply. Every minute it reads what those keys did (mints, burns, freezes, pauses, transfers out of other holders' accounts and key changes), each with its transaction. Once an hour the same read goes through a second RPC provider. The section On Solana is on /xstocks and /ondo, the JSON at /v1/solana, and the reading is open source at github.com/xplowdie/token2022-powers.",
    link: '/xstocks',
  },
  {
    // Dated the deploy day (move the date with the deploy if it slips).
    date: '2026-11-29',
    id: '2026-11-29-robinhood-page',
    title: "Robinhood's page, reordered and lighter",
    text: "Robinhood's page opens with the address check and its largest tokens, shows the evidence behind each answer at full width under the answers, keeps the total value and the week's movers open, and lists the 20 largest tokens. Every token's row, with filter, sort and heatmap, is at /robinhood/tokens; the addresses still blocked are at /robinhood/blocked.",
    link: '/robinhood',
  },
  {
    // Dated the deploy day (move the date with the deploy if it slips).
    date: '2026-11-29',
    id: '2026-11-29-find-token-issuers',
    title: 'find_token answers for the five issuers',
    text: "find_token, the MCP tool that turns a ticker or a company name into contract addresses, now answers for the five issuers pegproof compares: Coinbase's tokens on Base and Ondo's, xStocks' and bStocks' on Ethereum, BNB Chain and Robinhood Chain, next to Robinhood's, one match per token and chain. Stocks that only Coinbase lists now have their own page, for example /t/CAKE.",
    link: '/docs/mcp',
  },
  {
    // Dated the deploy day (move the date with the deploy if it slips).
    date: '2026-11-29',
    id: '2026-11-29-incidents-token',
    title: 'Incidents for one token, page by page',
    text: "The incidents feed (GET /api/v1/incidents and the MCP tool list_incidents) takes a token, ticker or address, to list only that token's incidents, and a cursor to reach older ones page by page. Before, it gave only the newest 100 across every token.",
    link: '/docs',
  },
  {
    // Dated the deploy day (move the date with the deploy if it slips).
    date: '2026-11-29',
    id: '2026-11-29-coinbase-record',
    title: "Coinbase's record of use",
    text: "pegproof now lists, day by day, what Coinbase's keys did on its tokens on Base: tokens registered, mint allowances changed, roles granted and revoked, redemptions paused and resumed, the supply manager's code replaced, and accounts blocked on the blocklist its tokens check, each with its transactions. The freeze answer on /coinbase now names the key that keeps that blocklist, which is not the tokens' admin.",
    link: '/events/coinbase',
  },
  {
    // Dated the deploy day (move the date with the deploy if it slips).
    date: '2026-11-28',
    id: '2026-11-28-claude-directory',
    title: "pegproof is in Claude's connector directory",
    text: "pegproof's MCP server is listed in Claude's connector directory, so it can be added to Claude without typing its address. A guide at /docs/mcp shows how to add it to Claude and other assistants, with one example request per tool. The MCP server now has its own limit of 600 requests a minute per client; the rest of the site keeps 100. find_token finds a stock by any issuer's name for it, and get_token_summary carries the result of each token's hourly check against its full mint and burn history.",
    link: '/docs/mcp',
  },
  {
    // Dated the deploy day (move the date with the deploy if it slips).
    date: '2026-11-27',
    id: '2026-11-27-everything-free',
    title: 'Everything is free',
    text: 'The JSON API and every MCP tool are now free, with no account and no key: the four /api/v1/ routes (a token\'s summary, its events, the incidents feed and past snapshots) and their MCP tools no longer take a payment. One limit applies to every route: 100 requests a minute per client.',
    link: '/docs',
  },
  {
    // Deployed on 2026-11-26 (move the date with the deploy if it slips).
    date: '2026-11-26',
    id: '2026-11-26-ondo-multiplier',
    title: "Who sets Ondo's multiplier",
    text: "Ondo's token contract has no multiplier of its own: Ondo publishes each token's multiplier in an oracle contract, on BNB Chain for 457 of its 484 tokens and on Ethereum for 11. One key can only raise a value there, by at most 1% to 5% a day, within limits that only multisigs can change; the multisigs can set any value through a corporate-action pause of at least 30 minutes. The answer on /ondo is now read, and green under the rules on /methodology.",
    link: '/ondo',
  },
  {
    // Deployed on 2026-11-26 (move the date with the deploy if it slips).
    date: '2026-11-26',
    id: '2026-11-26-bstocks-control',
    title: "bStocks' answers read from its verified code",
    text: "bStocks' four answers on /bstocks are now read from its contracts' verified source on BNB Chain: single keys mint, directly or through an operator wallet, with no cap in the token; single keys pause tokens and block addresses; one key can set the multiplier to any value, taking effect a second later; and the token has no function that takes tokens from an account. pegproof now finds 127 bStocks tokens on chain.",
    link: '/bstocks',
  },
  {
    // Deployed on 2026-11-26 (dated the deploy day).
    date: '2026-11-26',
    id: '2026-11-26-control-reads',
    title: "Who holds Coinbase's roles; a lookup tool for agents",
    text: "Coinbase's answers on /coinbase now name who holds each role on its 138 tokens on Base, read from the chain: one key asks the supply manager to mint within a 24-hour allowance, one key sets that allowance and can grant any role, one key can replace the supply manager's code, one key pauses, and nobody holds the seize role now. xStocks' freeze answer names who keeps the sanctions list that blocks addresses, and Ondo's answers name who can change its rate limits and the oracle behind its multiplier. Agents get a free MCP tool, list_address_issuers: every issuer list that includes an address, Coinbase's on Base included.",
    link: '/coinbase',
  },
  {
    // The day the comparison went live: deployed on 2026-11-26 (announced Monday 11-30).
    date: '2026-11-26',
    id: '2026-11-26-comparison',
    title: 'Five issuers, side by side',
    text: "The home page now compares the tokenized stocks of Robinhood, Coinbase, Ondo, xStocks and bStocks: one stock across issuers, and five checks for every token and every issuer (Supply, Minters, Multiplier, Token list, Issuer actions), each green when it adds up, red with its transactions, blue for an open question, or grey until checked. Robinhood's page moved to /robinhood and Coinbase's to /coinbase, where the results of the Coinbase checks are now public.",
    link: '/',
  },
  {
    date: '2026-11-17',
    id: '2026-11-17-mcp-tool-names',
    title: 'MCP tool names',
    text: 'The paid MCP tools are now get_token_summary, list_token_events, list_incidents and get_token_snapshot, and each description says which tool answers the neighbouring question. The old names still work.',
    link: '/docs#mcp',
  },
  {
    date: '2026-11-17',
    id: '2026-11-17-agent-discovery',
    title: 'More discovery files for agents',
    text: 'Agent directories can now find the MCP server through its server card at /mcp/server-card and through a catalog at /.well-known/ai-catalog.json (also /.well-known/ard.json), next to /llms.txt, /openapi.json and /.well-known/x402.',
    link: '/docs',
  },
  {
    date: '2026-11-09',
    id: '2026-11-09-coinbase-base',
    title: "Coinbase's stock tokens on Base",
    text: "pegproof now also reads Coinbase's B20 stock tokens on Base: supply against the full mint and burn history, how tokens are minted, roles, and every multiplier change next to Coinbase's announcement. Results come with the first report in early December.",
    link: '/coinbase',
  },
  {
    date: '2026-11-06',
    id: '2026-11-06-no-token',
    title: 'pegproof has no token',
    text: 'Every page now says it: pegproof has no token, and any token that uses the name is not ours.',
    link: '/',
  },
  {
    date: '2026-11-05',
    id: '2026-11-05-mcp-server',
    title: 'MCP server for agents',
    text: 'pegproof answers agents over MCP at https://pegproof.com/mcp. Free tools: check_address and find_token. Paid per call with x402 (USDC on Base or Arbitrum One): token summary, issuance events, incidents and a snapshot at a block. Listed in the official MCP registry as com.pegproof/pegproof.',
    link: '/docs',
  },
  {
    date: '2026-11-05',
    id: '2026-11-05-registry-v0-2-0',
    title: 'Token registry v0.2.0',
    text: 'The open token registry, release v0.2.0: all 203 Robinhood Stock Tokens with their contract and treasury addresses, under CC-BY-4.0.',
    link: 'https://github.com/xplowdie/rwa-registry/releases/tag/v0.2.0',
  },
  {
    date: '2026-11-05',
    id: '2026-11-05-history-backfill',
    title: 'Full history for newly listed tokens',
    text: 'When Robinhood lists a new stock token, its mint and burn history since launch is now loaded and reconciled automatically.',
    link: '/methodology',
  },
  {
    date: '2026-10-29',
    id: '2026-10-29-eight-tokens',
    title: 'Eight more tokens: 203 in all',
    text: 'V, JPM, MCD, GDX, PYPL, BMNR, DIS and UBER join the registry, each with its history since launch.',
    link: '/registry.json',
  },
  {
    date: '2026-10-29',
    id: '2026-10-29-discovery-files',
    title: 'Discovery files for agents',
    text: 'The paid routes and the address lookup are described in /openapi.json, /llms.txt and /.well-known/x402.',
    link: '/llms.txt',
  },
  {
    date: '2026-10-29',
    id: '2026-10-29-other-issuers',
    title: 'Other issuers in the address check',
    text: "The address check also recognises the tokens other issuers list on Robinhood Chain (Ondo Global Markets today), from each issuer's own list. Their supply is not reconciled.",
    link: '/docs',
  },
  {
    date: '2026-10-26',
    id: '2026-10-26-zeta',
    title: 'ZETA added',
    text: 'ZETA (Zeta Global) joins the registry.',
    link: '/t/ZETA',
  },
  {
    date: '2026-10-23',
    id: '2026-10-23-copycat-watch',
    title: 'Weekly copycat watch and an address check on the home page',
    text: "A weekly scan lists new contracts that copy a Robinhood token's ticker. A contract is called a look-alike only when its symbol is the registry ticker. The home page checks any address.",
    link: '/',
  },
  {
    date: '2026-10-19',
    id: '2026-10-19-address-check',
    title: 'Free address check',
    text: "GET /v1/address/{address}, free and without a key: Robinhood's token, a known look-alike (and what it imitates), or unknown.",
    link: '/v1/address/0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec',
  },
  {
    date: '2026-10-18',
    id: '2026-10-18-x402-v2',
    title: 'x402 v2 on Base and Arbitrum One',
    text: 'The paid API moves to x402 v2: pay per call in USDC on Base or on Arbitrum One.',
    link: '/docs',
  },
  {
    date: '2026-10-08',
    id: '2026-10-08-redesign',
    title: 'New page design',
    text: 'Every page redrawn: token pages lead with the checks, the look-alikes and how to verify them yourself.',
    link: '/',
  },
  {
    date: '2026-10-07',
    id: '2026-10-07-history-proof',
    title: 'Full-history proof',
    text: "Every token's supply is reconciled against its full mint and burn history since launch, rechecked every hour. Each token page has a verify.sh that re-checks it against any Robinhood Chain node.",
    link: '/status',
  },
  {
    date: '2026-10-05',
    id: '2026-10-05-launch',
    title: 'pegproof goes live',
    text: "Independent checks of Robinhood's Stock Tokens on Robinhood Chain: each token's supply read every 10 minutes and reconciled with its mint and burn events, free pages and a paid API.",
    link: '/',
  },
];

const absolute = (link: string, origin: string) => (link.startsWith('/') ? `${origin}${link}` : link);
const rfc822 = (date: string) => new Date(`${date}T00:00:00Z`).toUTCString();

const monthName = (ym: string) => new Date(`${ym}-01T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/** The entries under a heading per month, newest first; "On this page" lists the months. Each entry keeps
 * its id: the RSS feed and outside readers link /changes#{id}. */
export function renderChangesPage(changes: readonly Change[] = CHANGES): string {
  const months: { id: string; items: string[] }[] = [];
  for (const c of changes) {
    const id = c.date.slice(0, 7);
    if (months[months.length - 1]?.id !== id) months.push({ id, items: [] });
    const more = c.link ? ` <a href="${escapeHtml(c.link)}">More</a>` : '';
    months[months.length - 1]!.items.push(
      `<li id="${escapeHtml(c.id)}"><h3><time datetime="${escapeHtml(c.date)}">${escapeHtml(c.date)}</time>: ${escapeHtml(c.title)}</h3><p>${escapeHtml(c.text)}${more}</p></li>`
    );
  }
  const sections = months
    .map((m) => `<h2 id="${escapeHtml(m.id)}">${escapeHtml(monthName(m.id))}</h2>\n<ol class="changes">\n${m.items.join('\n')}\n</ol>`)
    .join('\n');
  const body = `<h1>What's new</h1>
<p>Dated changes to pegproof, newest first. Also as an <a href="/changes.xml">RSS feed</a>.</p>
${sections}`;
  return renderLayout("pegproof — what's new", body, { reading: true, contents: headingContents(body) });
}

export function changesRss(changes: readonly Change[] = CHANGES, origin: string = DEFAULT_ORIGIN): string {
  const items = changes
    .map(
      (c) => `<item>
<title>${escapeHtml(c.title)}</title>
<link>${escapeHtml(c.link ? absolute(c.link, origin) : `${origin}/changes#${c.id}`)}</link>
<guid isPermaLink="false">pegproof-${escapeHtml(c.id)}</guid>
<pubDate>${rfc822(c.date)}</pubDate>
<description>${escapeHtml(c.text)}</description>
</item>`
    )
    .join('\n');
  const built = changes.length > 0 ? `\n<lastBuildDate>${rfc822(changes[0]!.date)}</lastBuildDate>` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
<title>pegproof: what's new</title>
<link>${origin}/changes</link>
<description>Dated changes to pegproof: independent on-chain checks of Robinhood's Stock Tokens.</description>
<language>en</language>
<atom:link href="${origin}/changes.xml" rel="self" type="application/rss+xml"/>${built}
${items}
</channel>
</rss>
`;
}
