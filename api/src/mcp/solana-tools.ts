/**
 * The Solana tools, free: GET /v1/solana and GET /v1/solana/{mint} as tools, answering exactly the
 * routes' bodies (solana-routes.ts). Listed only while the Solana reading is on (tools.ts toolsFor); a
 * call while it is off gets the routes' message. Budget: get_solana_powers 1 statement on the Solana
 * database, get_solana_token 1 statement and 1 batch.
 */
import { solanaMintRoute, solanaSummaryRoute } from '../solana-routes.js';
import { routeResult, type ToolDef } from './protocol.js';

export const getSolanaPowersTool: ToolDef = {
  name: 'get_solana_powers',
  title: 'Get who controls xStocks and Ondo on Solana',
  description:
    "Get who holds each power over xStocks' and Ondo's tokenized stocks on Solana (Token-2022 mints): the keys that can mint, freeze, pause, move or burn tokens from any holder's account (permanent delegate) and change the multiplier, how many tokens each key covers, whether it signs through a multisig or a program, and what those keys did in the last 24 hours with the newest transaction of each kind. Free, no input. For one token's powers, supply, multiplier and recent uses, use get_solana_token. Same answer as GET https://pegproof.com/v1/solana.",
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  paid: false,
  async run(_args, { env }) {
    return routeResult(await solanaSummaryRoute(env), 'free');
  },
};

export const getSolanaTokenTool: ToolDef = {
  name: 'get_solana_token',
  title: "Get one Solana stock token's powers and uses",
  description:
    "Get one xStocks or Ondo token on Solana by its mint address: who can mint, freeze, pause, move or burn holders' tokens and change the multiplier, its supply, the multiplier in force now, and the last 50 uses of those powers and changes to them, each with its transaction signature, and the stock it tracks (underlying) with its page. Free. The mint is a base58 Solana address: to find it from a ticker or a company name, use find_token; for an 0x address use check_address or list_address_issuers, and for both issuers' keys at once use get_solana_powers. Same answer as GET https://pegproof.com/v1/solana/{mint}.",
  inputSchema: {
    type: 'object',
    properties: { mint: { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$', description: "The token's mint address on Solana, base58 (32 to 44 characters)." } },
    required: ['mint'],
    additionalProperties: false,
  },
  paid: false,
  async run(args, { env }) {
    const mint = typeof args.mint === 'string' ? args.mint : '';
    return routeResult(await solanaMintRoute(env, mint, new Date()), 'free');
  },
};
