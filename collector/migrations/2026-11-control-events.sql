-- Run once against the remote D1 database, from collector/, BEFORE deploying the collector that reads
-- Robinhood's role registry:
--   npx wrangler d1 execute pegproof --remote --file=migrations/2026-11-control-events.sql
--
-- Section 26 of 2026-09-remote-applied.sql: the role registry's control events (blocks, pauses, code
-- replacements, role grants and revokes), the record of use's source. Replayable.
CREATE TABLE IF NOT EXISTS control_events (
  tx_hash TEXT NOT NULL,
  log_index INTEGER NOT NULL,
  block INTEGER NOT NULL,
  ts TEXT NOT NULL,
  contract TEXT NOT NULL,
  event TEXT NOT NULL,
  role TEXT,
  account TEXT,
  sender TEXT,
  PRIMARY KEY (tx_hash, log_index)
);
CREATE INDEX IF NOT EXISTS idx_control_events_block ON control_events(block);
