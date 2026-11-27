-- Run once against the remote D1 database, from collector/:
--   npx wrangler d1 execute pegproof --remote --file=migrations/2026-10-detector-lock.sql
--
-- Section 21 of 2026-09-remote-applied.sql: the lease table for the tick overlap lock on the
-- detector section (detector-lock.ts). Replayable. Apply before or after the collector deploy:
-- without the table the collector runs its detectors unlocked, as before, and says so in the tick
-- note ("detector lock unavailable").
CREATE TABLE IF NOT EXISTS collector_leases (
  name TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
