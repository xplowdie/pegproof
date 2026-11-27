-- Run once against the remote D1 database, from collector/:
--   npx wrangler d1 execute pegproof --remote --file=migrations/2026-10-status-and-multipliers.sql
--
-- Sections 19 and 20 of 2026-09-remote-applied.sql, together: the token list check state table,
-- the /status page's daily table, Robinhood's published multipliers, and the fill of the daily
-- table from ticks and integrity_incidents. Every statement is replayable, and running the file
-- again re-syncs the daily tick and incident counters from those two tables.
--
-- Apply AFTER deploying the collector, BEFORE or after the api (both tolerate the tables missing).
CREATE TABLE IF NOT EXISTS robinhood_list_check (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_check_day TEXT NOT NULL,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  failure_alerted INTEGER NOT NULL DEFAULT 0,
  open_findings TEXT NOT NULL DEFAULT '[]',
  last_ok_at TEXT
);
CREATE TABLE IF NOT EXISTS public_status_daily (
  day TEXT PRIMARY KEY,
  ticks_total INTEGER NOT NULL DEFAULT 0,
  ticks_ok INTEGER NOT NULL DEFAULT 0,
  ticks_incomplete INTEGER NOT NULL DEFAULT 0,
  incidents_opened INTEGER NOT NULL DEFAULT 0,
  incidents_resolved INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS robinhood_token_multipliers (
  address TEXT PRIMARY KEY,
  current_multiplier TEXT NOT NULL,
  pending_multiplier TEXT,
  checked_day TEXT NOT NULL
);
INSERT INTO public_status_daily (day, ticks_total, ticks_ok, ticks_incomplete, incidents_opened, incidents_resolved, updated_at)
  SELECT substr(ts, 1, 10), COUNT(*), SUM(ok),
    SUM(CASE WHEN ok = 0 AND (note LIKE '%resolveAnchors failed:%' OR note LIKE '%tick body failed:%' OR note LIKE 'makeClients failed:%' OR note LIKE 'runTick threw unexpectedly:%') THEN 1 ELSE 0 END),
    0, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM ticks WHERE ts IS NOT NULL GROUP BY substr(ts, 1, 10)
  ON CONFLICT(day) DO UPDATE SET ticks_total = excluded.ticks_total, ticks_ok = excluded.ticks_ok,
    ticks_incomplete = excluded.ticks_incomplete, updated_at = excluded.updated_at;
INSERT INTO public_status_daily (day, ticks_total, ticks_ok, ticks_incomplete, incidents_opened, incidents_resolved, updated_at)
  SELECT substr(opened_at, 1, 10), 0, 0, 0, COUNT(*), SUM(resolved), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM integrity_incidents WHERE type IN ('r0a_divergence', 'r0b_divergence', 'rebaseline') GROUP BY substr(opened_at, 1, 10)
  ON CONFLICT(day) DO UPDATE SET incidents_opened = excluded.incidents_opened, incidents_resolved = excluded.incidents_resolved;
