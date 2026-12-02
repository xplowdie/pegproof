/**
 * GET /v1/solana and GET /v1/solana/{mint} as functions that return the route's answer, so the routes
 * (index.ts) and their MCP tools (mcp/solana-tools.ts) cannot drift apart. Reads go through
 * sol-read.ts, the one file that names SOL_DB. Both answer 503 while SOLANA_PUBLIC is off.
 */
import { SOLANA_ADDRESS } from '../../solana/src/core/types.js';
import { errorJson } from './envelope.js';
import type { Env } from './env.js';
import { CANONICAL_ORIGIN } from './address.js';
import { readSolMint, readSolSummaries, solanaEnabled } from './sol-read.js';
import { stockOfSolanaMint } from './solana-stocks.js';
import { stockIndex } from './stocks.js';

const ok = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' } });

const OFF = 'The Solana reading is not published yet.';

function unavailable(e: unknown): Response {
  console.error(`sol-read: ${e instanceof Error ? e.message : String(e)}`);
  return errorJson('The Solana reading is not available right now.', 503);
}

/** xStocks' and Ondo's Solana summaries: who holds each power, uses, changes. 1 statement on SOL_DB. */
export async function solanaSummaryRoute(env: Env): Promise<Response> {
  if (!solanaEnabled(env)) return errorJson(OFF, 503);
  try {
    return ok(await readSolSummaries(env));
  } catch (e) {
    return unavailable(e);
  }
}

/** One listed mint: the stock it tracks, its last read, the multiplier in force, its last 50 uses and changes. 1 statement
 * and 1 batch on SOL_DB; nothing is read for a malformed address. */
export async function solanaMintRoute(env: Env, mint: string, now: Date): Promise<Response> {
  if (!solanaEnabled(env)) return errorJson(OFF, 503);
  if (!SOLANA_ADDRESS.test(mint)) return errorJson('Not a Solana address (base58, 32 to 44 characters).', 400);
  let view: Awaited<ReturnType<typeof readSolMint>>;
  try {
    view = await readSolMint(env, mint, now);
  } catch (e) {
    return unavailable(e);
  }
  if (!view) return errorJson(`No mint ${mint} on the xStocks or Ondo lists pegproof reads on Solana.`, 404);
  // The stock it tracks and its page, when the mint joins one (solana-stocks.ts); null otherwise.
  const key = stockOfSolanaMint(mint);
  const { mint: m, issuer, symbol, ...rest } = view;
  return ok({ mint: m, issuer, symbol, underlying: key ? (stockIndex().get(key)?.ticker ?? key) : null, page: key ? `${CANONICAL_ORIGIN}/t/${key}#on-solana` : null, ...rest });
}
