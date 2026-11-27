-- Run once against the remote D1 database, from collector/:
--   npx wrangler d1 execute pegproof --remote --file=migrations/2026-10-registry-seed-hash.sql
--
-- Section 22 of 2026-09-remote-applied.sql: the collector's key/value table, whose
-- 'registry_hash' row lets a cold isolate skip re-seeding an unchanged registry. Replayable. Apply
-- before or after the collector deploy: without the table the collector re-seeds on every cold
-- isolate, as before.
CREATE TABLE IF NOT EXISTS collector_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
