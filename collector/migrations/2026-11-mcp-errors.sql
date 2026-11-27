-- Run once against the remote D1 database, from collector/:
--   npx wrangler d1 execute pegproof --remote --file=migrations/2026-11-mcp-errors.sql
--
-- Why a counted MCP tool call ended in 'error' (api/src/mcp/usage.ts), per day, tool and client name.
-- No wallet, no input, no IP. Apply BEFORE the api deploy that writes it (until then each error's
-- reason fails to count and is logged; the answer and the mcp_usage count are unaffected).
CREATE TABLE IF NOT EXISTS mcp_errors (
  day TEXT NOT NULL,
  tool TEXT NOT NULL,
  client TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('invalid_input','not_found','unavailable','internal')),
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, tool, client, reason)
);
