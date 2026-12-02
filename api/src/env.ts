/** A Workers rate-limit binding (wrangler.jsonc `ratelimits`). */
export type RateLimiter = { limit(options: { key: string }): Promise<{ success: boolean }> };

export interface Env {
  DB: D1Database;
  /** "1" serves the public surface; anything else, unset included, answers 503 on every route. */
  PUBLIC_ENABLED: string;
  /** Optional per-IP rate-limit binding; absent means no per-IP limit. */
  PUBLIC_LIMITER?: RateLimiter;
  /** The same, for POST /mcp alone: calls from an assistant's servers share a few addresses, so the
   * MCP server gets its own, larger budget. Absent: /mcp counts under PUBLIC_LIMITER. */
  MCP_LIMITER?: RateLimiter;
  /** x402 secrets (this worker has no RPC key): the address paid on Base and on Arbitrum One (an
   * EIP-55 checksummed or all-lowercase address), and the CDP API key the Coinbase facilitator
   * authenticates. Any of them missing or malformed: the paid routes answer 503 (x402-gate.ts). */
  /** The payments switch (payments.ts): "1" charges with x402; anything else serves everything free. */
  PAYMENTS?: string;
  PAY_TO_ADDRESS?: string;
  CDP_API_KEY_ID?: string;
  CDP_API_KEY_SECRET?: string;
  /** The official MCP registry's HTTP domain proof (`v=MCPv1; k=ed25519; p=<public key>`), served at
   * /.well-known/mcp-registry-auth. Public; unset means 404. */
  MCP_REGISTRY_AUTH?: string;
  /** Read-only binding to the B20 monitor's database (pegproof-b20), read only by b20-read.ts. */
  B20_DB?: D1Database;
  /** "1" shows Coinbase's B20 results; anything else, unset included, shows no Coinbase address or
   * figure and reads nothing from B20_DB. Off until the first B20 report. */
  B20_PUBLIC?: string;
  /** Read-only binding to the multiplier reader's database (pegproof-multiplier), read only by mult-read.ts. */
  MULT_DB?: D1Database;
  /** "1" colours the Multiplier pill from MULT_DB; anything else keeps it grey and reads nothing. */
  MULTIPLIER_PILL?: string;
  /** Read-only binding to the Solana reader's database (pegproof-solana), read only by sol-read.ts. */
  SOL_DB?: D1Database;
  /** "1" shows the On Solana section, /v1/solana and their docs; anything else reads nothing from SOL_DB. */
  SOLANA_PUBLIC?: string;
}
