-- Run once against the remote D1 database, from collector/, BEFORE deploying the collector that reads
-- the registry tokens' multiplier events:
--   npx wrangler d1 execute pegproof --remote --file=migrations/2026-12-multiplier-events.sql
--
-- Section 27 of 2026-09-remote-applied.sql: the tokens' multiplier changes, the morning report's
-- source of multiplier leads. Replayable.
CREATE TABLE IF NOT EXISTS multiplier_events (
  tx_hash TEXT NOT NULL,
  log_index INTEGER NOT NULL,
  block INTEGER NOT NULL,
  ts TEXT NOT NULL,
  token TEXT NOT NULL,
  event TEXT NOT NULL,
  old TEXT,
  new TEXT NOT NULL,
  effective_at INTEGER NOT NULL,
  PRIMARY KEY (tx_hash, log_index)
);
