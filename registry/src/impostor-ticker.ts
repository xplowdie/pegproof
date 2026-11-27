/**
 * The impostor ticker rule, read from registry/schema/impostors.schema.json so the schema and the
 * code paths that add or publish impostors (build.ts, api/scripts/registry-build.ts) cannot drift.
 * Impostor tickers are attacker-chosen on-chain symbols: lowercase and odd punctuation are allowed,
 * but not control characters, bidi or invisible formatting characters, or a leading formula
 * character (=, +, -, @) that a spreadsheet would evaluate.
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const schema = require('../schema/impostors.schema.json') as { items: { properties: { ticker: { pattern: string } } } };

export const IMPOSTOR_TICKER_PATTERN: string = schema.items.properties.ticker.pattern;
const IMPOSTOR_TICKER_RE = new RegExp(IMPOSTOR_TICKER_PATTERN, 'u');

export function isSafeImpostorTicker(ticker: string): boolean {
  return IMPOSTOR_TICKER_RE.test(ticker);
}
