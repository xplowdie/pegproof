-- Run once against the remote D1 database, from collector/:
--   npx wrangler d1 execute pegproof --remote --file=migrations/2026-11-mcp-usage.sql
--
-- Section 24 of 2026-09-remote-applied.sql: daily use counts of the MCP server at /mcp (api).
-- No wallet, no input, no IP: a count per day, method, tool, client name, user-agent product and
-- outcome. Apply BEFORE the api deploy that writes it (until then every count fails and is logged).
CREATE TABLE IF NOT EXISTS mcp_usage (
  day TEXT NOT NULL,
  method TEXT NOT NULL,
  tool TEXT NOT NULL DEFAULT '',
  client TEXT NOT NULL,
  ua TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('free','challenged','settled','refused','error')),
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, method, tool, client, ua, outcome)
);
