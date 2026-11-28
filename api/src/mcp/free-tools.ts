/**
 * The free tools. check_address is GET /v1/address/{address} as a tool (1 D1 read). find_token turns
 * a ticker or a company name into the tokens pegproof knows, from memory (0 D1): Robinhood's
 * registry first, then the tokens other issuers list on the same chain. list_address_issuers is
 * GET /v1/lookup/{address} as a tool: every issuer list that includes an address, on every chain read
 * (0 D1; +1 on the B20 database for Coinbase's list when B20_PUBLIC is on).
 */
import { stockKey } from '../../../registry/src/stock-key.js';
import { ADDRESS_PARAM, INVALID_ADDRESS, ROBINHOOD_CHAIN_ID, addressAnswer } from '../address.js';
import { lookupWithCoinbase } from '../lookup.js';
import { readListCheckFreshness } from '../reads.js';
import { impostorsOf } from '../resolve.js';
import { OTHER_ISSUER_TOKENS, REGISTRY } from '../registry.gen.js';
import { errorResult, jsonResult, type ToolDef } from './protocol.js';

export interface FindTokenMatch {
  issuer: string;
  issuer_name: string;
  ticker: string;
  underlying: string | null;
  name: string;
  address: string;
  chain_id: typeof ROBINHOOD_CHAIN_ID;
  supply_checked: boolean;
  look_alikes: { address: string; name: string }[];
}

const MAX_MATCHES = 10;

/** Said once per answer that holds another issuer's token. */
export const OTHER_ISSUER_NOTE =
  "a match whose issuer is not robinhood comes from that issuer's own published contract list, of which pegproof keeps a dated copy checked on-chain; pegproof does not check that token's supply.";
const QUERY_MAX = 64;

/** The company part of a listed name: "NVIDIA • Robinhood Token" → "NVIDIA", "NVIDIA (Ondo Tokenized)" →
 * "NVIDIA". Matching the issuer's wrapper words would return every token of that issuer. */
function companyOf(name: string): string {
  return name.replace(/\s*•\s*Robinhood Token\s*$/u, '').replace(/\s*\([^)]*\)\s*$/u, '').trim();
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function namesWord(company: string, query: string): boolean {
  return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(query)}(?![\\p{L}\\p{N}])`, 'iu').test(company);
}

/** Case-insensitive: the stocks the query names at any issuer (equal to a ticker, or another issuer's
 * underlying, or a whole word of the company name), then every token of those stocks, so a name one
 * issuer uses finds the others' token too ("SpaceX" is Ondo's name, Robinhood's is "Space Exploration
 * Technologies Corp."); another issuer's own ticker (NVDAon) finds that token alone. A Robinhood Stock
 * Token's ticker is the stock's. Robinhood's tokens first, then
 * other issuers'; every match (find_token cuts the list). */
export function findTokens(query: string): FindTokenMatch[] {
  const q = query.trim().toLowerCase();
  const key = stockKey(query);
  const stocks = new Set([
    ...REGISTRY.filter((e) => stockKey(e.ticker) === key || namesWord(companyOf(e.name), q)).map((e) => stockKey(e.ticker)),
    ...OTHER_ISSUER_TOKENS.filter((t) => stockKey(t.underlying) === key || namesWord(companyOf(t.name), q)).map((t) => stockKey(t.underlying)),
  ]);
  const robinhood = REGISTRY.filter((e) => stocks.has(stockKey(e.ticker))).map(
    (e): FindTokenMatch => ({
      issuer: 'robinhood',
      issuer_name: 'Robinhood',
      ticker: e.ticker,
      underlying: e.ticker,
      name: e.name,
      address: e.address,
      chain_id: ROBINHOOD_CHAIN_ID,
      supply_checked: true,
      look_alikes: impostorsOf(e.address)
        .filter((i) => i.classification === 'impostor')
        .map((i) => ({ address: i.address, name: i.name })),
    })
  );
  // Another issuer's own ticker (NVDAon) names that one token, not the stock: it is matched alone.
  const others = OTHER_ISSUER_TOKENS.filter((t) => stockKey(t.ticker) === key || stocks.has(stockKey(t.underlying))).map(
    (t): FindTokenMatch => ({
      issuer: t.issuer,
      issuer_name: t.issuer_name,
      ticker: t.ticker,
      underlying: t.underlying,
      name: t.name,
      address: t.address,
      chain_id: ROBINHOOD_CHAIN_ID,
      supply_checked: false,
      look_alikes: [],
    })
  );
  return [...robinhood, ...others];
}

export const checkAddressTool: ToolDef = {
  name: 'check_address',
  title: 'Check a stock token address',
  description:
    "Check a contract address on Robinhood Chain before buying, holding or accepting it: a token in Robinhood's list, a known look-alike, or unknown. Free, and about identity only: for a listed token's supply, multiplier and integrity flags, use get_token_summary. A look-alike answer names the token it imitates; another issuer's listed token is unknown with issuer_list. For an address on Base, Ethereum or BNB Chain, use list_address_issuers. Same answer as GET https://pegproof.com/v1/address/{address}.",
  inputSchema: {
    type: 'object',
    properties: { address: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$', description: 'The contract address, 0x followed by 40 hex digits, either case.' } },
    required: ['address'],
    additionalProperties: false,
  },
  paid: false,
  async run(args, { env }) {
    const address = args.address;
    if (typeof address !== 'string' || !ADDRESS_PARAM.test(address)) return errorResult(INVALID_ADDRESS, 'invalid_input');
    return jsonResult(addressAnswer(address, await readListCheckFreshness(env.DB)), 'free');
  },
};

export const listAddressIssuersTool: ToolDef = {
  name: 'list_address_issuers',
  title: 'List the issuers that list an address',
  description:
    "List every issuer whose published token list includes an EVM address, one match per chain: Coinbase's tokenized stocks on Base, Robinhood's Stock Tokens on Robinhood Chain, Ondo Global Markets and xStocks on Ethereum and BNB Chain. Free. An address on no list gets the look-alike catalogue's answer, and chains_read says which chains' lists were read. For Robinhood Chain identity with look-alikes, use check_address. Same answer as GET https://pegproof.com/v1/lookup/{address}.",
  inputSchema: {
    type: 'object',
    properties: { address: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$', description: 'The contract address, 0x followed by 40 hex digits, either case.' } },
    required: ['address'],
    additionalProperties: false,
  },
  paid: false,
  async run(args, { env }) {
    const address = args.address;
    if (typeof address !== 'string' || !ADDRESS_PARAM.test(address)) return errorResult(INVALID_ADDRESS, 'invalid_input');
    return jsonResult(await lookupWithCoinbase(env, address), 'free');
  },
};

export const findTokenTool: ToolDef = {
  name: 'find_token',
  title: 'Find a stock token by ticker or name',
  description:
    "Find the contract address of a stock token on Robinhood Chain by ticker or company name, before an agent buys it. Free. Use it when you have a name, not an address; to check an address you already have, use check_address. Returns Robinhood's tokens with the look-alikes pegproof knows of, then other issuers' listed tokens (pegproof does not check their supply). At most 10 matches: total counts them all and truncated says when the list was cut.",
  inputSchema: {
    type: 'object',
    properties: { query: { type: 'string', minLength: 1, maxLength: QUERY_MAX, description: 'A ticker (NVDA) or a company name (Nvidia).' } },
    required: ['query'],
    additionalProperties: false,
  },
  paid: false,
  async run(args) {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (query === '' || query.length > QUERY_MAX) return errorResult(`query must be a ticker or a company name of 1-${QUERY_MAX} characters.`, 'invalid_input');
    const all = findTokens(query);
    const matches = all.slice(0, MAX_MATCHES);
    const note = matches.some((m) => !m.supply_checked) ? { note: OTHER_ISSUER_NOTE } : {};
    return jsonResult({ query, matches, total: all.length, truncated: all.length > MAX_MATCHES, ...note }, 'free');
  },
};
