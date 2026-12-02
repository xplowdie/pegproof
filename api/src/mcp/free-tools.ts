/**
 * The free tools. check_address is GET /v1/address/{address} as a tool (1 D1 read). find_token turns
 * a ticker or a company name into the tokens of the five issuers pegproof compares, from memory and,
 * while B20_PUBLIC is on, Coinbase's list in the B20 summary (+1 on the B20 database). list_address_issuers is
 * GET /v1/lookup/{address} as a tool: every issuer list that includes an address, on every chain read
 * (0 D1; +1 on the B20 database for Coinbase's list when B20_PUBLIC is on).
 */
import { stockKey } from '../../../registry/src/stock-key.js';
import { ADDRESS_PARAM, INVALID_ADDRESS, addressAnswer } from '../address.js';
import { ISSUER_NAMES, lookupWithCoinbase } from '../lookup.js';
import { readB20 } from '../b20-read.js';
import { withCoinbaseIndex } from '../comparison.js';
import { listedByAddress, listedTokens, type ListedSolanaMint } from '../issuer-lists.js';
import { solanaEnabled } from '../sol-read.js';
import { solanaMintsOfStock } from '../solana-stocks.js';
import { ISSUER_IDS, type IssuerId } from '../pill-types.js';
import { coinbaseStockKey } from '../pills/coinbase.js';
import { CHAIN_NAMES } from '../render/token-page.js';
import { stockIndex, type Stock } from '../stocks.js';
import { readListCheckFreshness } from '../reads.js';
import { entryForAddress, impostorsOf } from '../resolve.js';
import { REGISTRY } from '../registry.gen.js';
import { errorResult, jsonResult, type ToolDef } from './protocol.js';

export interface FindTokenMatch {
  issuer: string;
  issuer_name: string;
  ticker: string;
  underlying: string | null;
  name: string;
  /** An 0x address, lowercase; on Solana the mint as written (base58 is case-sensitive). */
  address: string;
  /** null on Solana, which has no EVM chain id: `chain` names it. */
  chain_id: number | null;
  chain: string;
  supply_checked: boolean;
  look_alikes: { address: string; name: string }[];
}

const MAX_MATCHES = 10;

/** Said once per answer that holds a token whose supply pegproof does not check. */
export const OTHER_ISSUER_NOTE =
  "supply_checked is true where pegproof checks the token's supply against its mint and burn history: Robinhood's tokens, and Coinbase's from the list Coinbase publishes, read daily. The other matches come from Ondo's and xStocks' published lists (a dated copy, checked on-chain) and from bStocks tokens found on chain; pegproof does not check their supply.";

const QUERY_MAX = 64;

/** The company part of a listed name: "NVIDIA • Robinhood Token" → "NVIDIA", "NVIDIA (Ondo Tokenized)" →
 * "NVIDIA". Matching the issuer's wrapper words would return every token of that issuer. */
function companyOf(name: string): string {
  return name.replace(/\s*•\s*Robinhood Token\s*$/u, '').replace(/\s*\([^)]*\)\s*$/u, '').trim();
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whether a company name has the query as a whole word; the pattern is built once per query. */
function wordIn(query: string): (company: string) => boolean {
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(query)}(?![\\p{L}\\p{N}])`, 'iu');
  return (company) => re.test(company);
}

/** Built once per isolate: every static company name (Robinhood's registry, the issuers' lists, the stock
 * index) with the stock it names, and the stocks each other issuer's own symbol (NVDAon) names. */
let statics: { names: { company: string; key: string }[]; ownSymbols: Map<string, Set<string>> } | null = null;
function staticLookups(): NonNullable<typeof statics> {
  if (statics) return statics;
  const names = [
    ...REGISTRY.map((e) => ({ company: companyOf(e.name), key: stockKey(e.ticker) })),
    ...listedTokens().flatMap((t) => (t.underlying ? [{ company: companyOf(t.name), key: stockKey(t.underlying) }] : [])),
    ...[...stockIndex().values()].map((s) => ({ company: companyOf(s.name), key: s.key })),
  ];
  const ownSymbols = new Map<string, Set<string>>();
  for (const s of stockIndex().values())
    for (const t of s.tokens) if (t.issuer !== 'robinhood') ownSymbols.set(stockKey(t.symbol), (ownSymbols.get(stockKey(t.symbol)) ?? new Set()).add(s.key));
  return (statics = { names, ownSymbols });
}

/** Case-insensitive: the stocks the query names at any issuer (equal to a stock's ticker, or a whole word
 * of a company name as any issuer writes it), then every token of those stocks at every issuer and
 * chain, so a name one issuer uses finds the others' token too ("SpaceX" is Ondo's name, Robinhood's is
 * "Space Exploration Technologies Corp."); an issuer's own symbol (NVDAon, CAKEc) also finds that token
 * alone. One match per token and chain, by ISSUER_IDS (Robinhood and Coinbase, whose supply pegproof checks, first), then the stocks' order, then chain; every
 * match (find_token cuts the list). `index` carries Coinbase's tokens while B20 is on. */
export function findTokens(
  query: string,
  index: ReadonlyMap<string, Stock>,
  coinbase: readonly { symbol: string; name: string; address: string }[] = [],
  limit = Infinity,
  solana = false
): { matches: FindTokenMatch[]; total: number } {
  const key = stockKey(query);
  const word = wordIn(query.trim().toLowerCase());
  const { names, ownSymbols } = staticLookups();
  const keys = new Set<string>();
  // A ticker names its stock alone: "NVDA" is also a word in leveraged funds' names (NVDLx).
  if (index.has(key)) keys.add(key);
  else {
    for (const n of names) if (word(n.company)) keys.add(n.key);
    for (const t of coinbase) if (word(companyOf(t.name))) keys.add(coinbaseStockKey(t.symbol));
  }
  // Another issuer's own symbol names that token, not its stock.
  const own = new Set(ownSymbols.get(key));
  for (const t of coinbase) if (stockKey(t.symbol) === key) own.add(coinbaseStockKey(t.symbol));

  type Row = { stock: Stock; issuer: IssuerId; o: number } & ({ token: Stock['tokens'][number]; chain_id: number } | { mint: ListedSolanaMint });
  const rows: Row[] = [];
  let order = 0;
  for (const s of index.values()) {
    const whole = keys.has(s.key);
    if (!whole && !own.has(s.key)) continue;
    for (const t of s.tokens) {
      if (!t.address || !(whole || (t.issuer !== 'robinhood' && stockKey(t.symbol) === key))) continue;
      const o = order++;
      for (const chain_id of [...t.chain_ids].sort((a, b) => a - b)) rows.push({ stock: s, issuer: t.issuer, token: t, chain_id, o });
    }
    // The stock's Solana tokens, numbered after its EVM ones so each sorts after its issuer's EVM rows.
    if (solana) for (const m of solanaMintsOfStock(s.key)) if (whole || stockKey(m.symbol) === key) rows.push({ stock: s, issuer: m.issuer, mint: m, o: order++ });
  }
  const chainOrder = (r: Row) => ('mint' in r ? Infinity : r.chain_id);
  rows.sort((a, b) => ISSUER_IDS.indexOf(a.issuer) - ISSUER_IDS.indexOf(b.issuer) || a.o - b.o || chainOrder(a) - chainOrder(b));

  const coinbaseName = new Map(coinbase.map((t) => [t.address.toLowerCase(), t.name]));
  const nameOf = (s: Stock, t: Stock['tokens'][number]): string =>
    (t.issuer === 'robinhood' ? entryForAddress(t.address!)?.name : t.issuer === 'coinbase' ? coinbaseName.get(t.address!) : listedByAddress(t.address!)?.name) ?? s.name;
  // Names and look-alikes only for the matches returned.
  const matches = rows.slice(0, limit).map((r): FindTokenMatch => {
    const { stock } = r;
    if ('mint' in r) {
      const m = r.mint;
      return {
        issuer: m.issuer,
        issuer_name: ISSUER_NAMES[m.issuer],
        ticker: m.symbol,
        underlying: stock.ticker,
        name: m.name,
        address: m.mint,
        chain_id: null,
        chain: 'Solana',
        supply_checked: false,
        look_alikes: [],
      };
    }
    const { token, chain_id } = r;
    return {
      issuer: token.issuer,
      issuer_name: ISSUER_NAMES[token.issuer],
      ticker: token.symbol,
      underlying: stock.ticker,
      name: nameOf(stock, token),
      address: token.address!,
      chain_id,
      chain: CHAIN_NAMES[chain_id] ?? `chain ${chain_id}`,
      supply_checked: token.issuer === 'robinhood' || token.issuer === 'coinbase',
      look_alikes:
        token.issuer === 'robinhood'
          ? impostorsOf(token.address!)
              .filter((i) => i.classification === 'impostor')
              .map((i) => ({ address: i.address, name: i.name }))
          : [],
    };
  });
  return { matches, total: rows.length };
}

export const checkAddressTool: ToolDef = {
  name: 'check_address',
  title: 'Check a stock token address',
  description:
    "Check a contract address on Robinhood Chain before buying, holding or accepting it: a token in Robinhood's list, a known look-alike, or unknown. Free, and about identity only: for a listed token's supply, multiplier and integrity flags, use get_token_summary. A look-alike answer names the token it imitates; another issuer's listed token is unknown with issuer_list. For an address on Base, Ethereum or BNB Chain, use list_address_issuers. Same answer as GET https://pegproof.com/v1/address/{address}.",
  solanaDescription:
    "Check a contract address on Robinhood Chain before buying, holding or accepting it: a token in Robinhood's list, a known look-alike, or unknown. Free, and about identity only: for a listed token's supply, multiplier and integrity flags, use get_token_summary. A look-alike answer names the token it imitates; another issuer's listed token is unknown with issuer_list. For an address on Base, Ethereum or BNB Chain, use list_address_issuers; for a Solana mint, get_solana_token. Same answer as GET https://pegproof.com/v1/address/{address}.",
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
  solanaDescription:
    "List every issuer whose published token list includes an EVM address, one match per chain: Coinbase's tokenized stocks on Base, Robinhood's Stock Tokens on Robinhood Chain, Ondo Global Markets and xStocks on Ethereum and BNB Chain. Free. An address on no list gets the look-alike catalogue's answer, and chains_read says which chains' lists were read. For Robinhood Chain identity with look-alikes, use check_address; for a Solana mint, use get_solana_token. Same answer as GET https://pegproof.com/v1/lookup/{address}.",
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
    "Find a stock token's contract address by ticker or company name, at the five issuers pegproof compares. Free. Use it when you have a name, not an address; to check an address you already have, use check_address (Robinhood Chain) or list_address_issuers (every chain). One match per token and chain: Robinhood's on Robinhood Chain first, with the look-alikes pegproof knows of, then Coinbase's on Base, then Ondo's, xStocks' and bStocks' on Ethereum, BNB Chain and Robinhood Chain. supply_checked says whose supply pegproof checks. At most 10 matches: total counts them all and truncated says when the list was cut.",
  solanaDescription:
    "Find a stock token's contract address by ticker or company name, at the five issuers pegproof compares. Free. Use it when you have a name, not an address; to check an address you already have, use check_address (Robinhood Chain), list_address_issuers (every EVM chain) or get_solana_token (a Solana mint). One match per token and chain: Robinhood's on Robinhood Chain first, with the look-alikes pegproof knows of, then Coinbase's on Base, then Ondo's, xStocks' and bStocks' on Ethereum, BNB Chain and Robinhood Chain, and Ondo's and xStocks' on Solana after their other chains (chain Solana, chain_id null, the mint as address). supply_checked says whose supply pegproof checks. At most 10 matches: total counts them all and truncated says when the list was cut.",
  inputSchema: {
    type: 'object',
    properties: { query: { type: 'string', minLength: 1, maxLength: QUERY_MAX, description: 'A ticker (NVDA) or a company name (Nvidia).' } },
    required: ['query'],
    additionalProperties: false,
  },
  paid: false,
  async run(args, { env }) {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (query === '' || query.length > QUERY_MAX) return errorResult(`query must be a ticker or a company name of 1-${QUERY_MAX} characters.`, 'invalid_input');
    const b20 = await readB20(env);
    const { matches, total } = findTokens(query, withCoinbaseIndex(stockIndex(), b20), b20?.summary?.tokens ?? [], MAX_MATCHES, solanaEnabled(env));
    const note = matches.some((m) => !m.supply_checked) ? { note: OTHER_ISSUER_NOTE } : {};
    return jsonResult({ query, matches, total, truncated: total > MAX_MATCHES, ...note }, 'free');
  },
};
