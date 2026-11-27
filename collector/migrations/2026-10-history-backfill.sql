-- Run once against the remote D1 database, from collector/:
--   npx wrangler d1 execute pegproof --remote --file=migrations/2026-10-history-backfill.sql
--
-- Section 23 of 2026-09-remote-applied.sql: the state table of the automatic history backfill
-- (history-backfill.ts), with every token already present marked done. Replayable.
-- Apply BEFORE the collector deploy that uses it: a token added by a collector deploy that runs
-- first would be marked done here and never backfilled.
CREATE TABLE IF NOT EXISTS history_backfill (
  token_id INTEGER PRIMARY KEY REFERENCES tokens(id),
  state TEXT NOT NULL CHECK (state IN ('queued','loaded','verifying','done','manual')),
  start_block INTEGER,
  next_block INTEGER,
  end_block INTEGER,
  bucket_next INTEGER,
  note TEXT,
  queued_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT OR IGNORE INTO history_backfill (token_id, state, note, queued_at, updated_at)
  SELECT id, 'done', 'present before automatic backfill', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM tokens;
