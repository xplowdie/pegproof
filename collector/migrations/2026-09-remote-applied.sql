-- DOCUMENTARY migration history.
--
-- This file is NOT executed by any test/build/deploy tooling (schema.sql — CREATE TABLE/INDEX IF
-- NOT EXISTS — remains the single source of truth for what the SCHEMA should look like, applied
-- fresh on every local/test D1 instance). This file exists because schema.sql's own
-- "IF NOT EXISTS" guards are silent no-ops against the REMOTE production database once a table
-- already exists without a new column: every one of the migrations below had to be applied by
-- hand via `wrangler d1 execute --remote` BEFORE the code that depends on it was deployed. Without
-- one committed, ordered record that history is easy to lose — exactly the gap an earlier incident
-- ("no such column: alert_type" — a migration applied selectively instead of from schema.sql's
-- full diff, see entry 3 below) exposed.
--
-- Reconstructed from the order in which changes to schema.sql actually landed, cross-referenced
-- against dated deploy records for WHEN each was applied to the remote database. Statements are
-- exactly what was run (or, for entries marked PENDING, exactly what must be run before the
-- corresponding deploy) — copy/paste-able into `wrangler d1 execute pegproof-collector --remote
-- --command "..."` one at a time, in this order, top to bottom.
--
-- BASE SCHEMA (2026-09-02): tokens, cursors, events, balance_snapshots,
-- anomalies, integrity_incidents, gaps, ticks, alerts_outbox — deployed as the full schema.sql at
-- the project's initial launch. Not a later migration — the starting point everything
-- below incrementally alters. Not reproduced here; see schema.sql's own CREATE TABLE statements
-- (minus every ALTER/CREATE below) for that original shape.

-- =============================================================================================
-- 1. (2026-09-03) D1 index fixes — 4 indexes for full-table-scan read hot
--    paths surfaced by d1 insights. Applied 2026-09-03
--    ~00:05 UTC, idempotent (CREATE INDEX IF NOT EXISTS), alongside re-enabling the GH relay
--    workflow. APPLIED.
-- =============================================================================================
CREATE INDEX IF NOT EXISTS idx_snap_token_ts ON balance_snapshots(token_id, ts);
CREATE INDEX IF NOT EXISTS idx_snap_ts ON balance_snapshots(ts);
CREATE INDEX IF NOT EXISTS idx_incidents_token_type_resolved ON integrity_incidents(token_id, type, resolved);
CREATE INDEX IF NOT EXISTS idx_incidents_opened_at ON integrity_incidents(opened_at);

-- =============================================================================================
-- 2. (2026-09-04) ingest_dirty: the queue that fixed R1/R2/R3/R5
--    being blind to relay-ingested events. Original shape (no surrogate id yet — see #4 below
--    for the redesign). Migrated + deployed ~2026-09-04 09:20 UTC — this is also the
--    timestamp the 7-day shadow-phase gate clock restarted from. APPLIED.
-- =============================================================================================
CREATE TABLE IF NOT EXISTS ingest_dirty (
  token_id INTEGER NOT NULL REFERENCES tokens(id),
  from_block INTEGER NOT NULL,
  to_block INTEGER NOT NULL,
  PRIMARY KEY (token_id, from_block)
);

-- =============================================================================================
-- 3. (2026-09-07) Alert outbox coalescing: two new nullable columns on alerts_outbox carrying the (type, token) dedupe key,
--    plus the index serving that dedupe read. Deployed 2026-09-09 ~06:15 UTC.
--    INCIDENT (documented lesson): the deploy went out without its accompanying migration notes,
--    and the index alone was migrated selectively from the diff —
--    the first production tick after deploy failed with "no such column: alert_type" until these
--    two ALTER TABLE statements were applied by hand. Root cause of THIS file's own existence:
--    the migration is extracted from the COMPLETE diff of schema.sql, never selectively. APPLIED (after the
--    incident fix).
-- =============================================================================================
ALTER TABLE alerts_outbox ADD COLUMN alert_type TEXT;
ALTER TABLE alerts_outbox ADD COLUMN token_id INTEGER;
CREATE INDEX IF NOT EXISTS idx_alerts_outbox_delivered_ts ON alerts_outbox(delivered, ts);

-- =============================================================================================
-- 4. (2026-09-09) Separating emission/redemption roles
--    end-to-end, plus the per-consumer watermark redesign for ingest_dirty (forward
--    compatibility: a second consumer, the materializer, needs to track its OWN progress over
--    the same physical queue without starving the first). Deployed 2026-09-09 ~08:50
--    UTC — migrations #1-#3 of that release were applied BEFORE deploy (the lesson from
--    #3 above, already learned by this point).
--
--    ingest_dirty's PRIMARY KEY change (composite -> surrogate id) is NOT expressible as a plain
--    ALTER TABLE in SQLite/D1 — applied as a genuine DROP + CREATE. Documented as ACCEPTABLE
--    (in the commit message): the table is an ephemeral queue; any rows lost by the
--    recreate are events the next tick's own ingest()/relay simply reprocesses from `events` —
--    no data this table itself holds is otherwise durable or authoritative.
-- =============================================================================================
ALTER TABLE tokens ADD COLUMN redemption_addresses TEXT;

DROP TABLE IF EXISTS ingest_dirty;
CREATE TABLE ingest_dirty (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_id INTEGER NOT NULL REFERENCES tokens(id),
  from_block INTEGER NOT NULL,
  to_block INTEGER NOT NULL,
  UNIQUE (token_id, from_block)
);
CREATE TABLE IF NOT EXISTS dirty_watermarks (
  consumer TEXT PRIMARY KEY,
  last_id INTEGER NOT NULL DEFAULT 0
);

-- =============================================================================================
-- 5. (2026-09-09/10) Automatic registry-growth discovery
--    (discovery_candidates: GLD/SHY-style tokens found via mints to a known treasury from an
--    address not yet in REGISTRY). Deployed 2026-09-10. APPLIED.
-- =============================================================================================
CREATE TABLE IF NOT EXISTS discovery_candidates (
  address TEXT PRIMARY KEY,
  first_block INTEGER NOT NULL,
  last_block INTEGER NOT NULL,
  mint_count INTEGER NOT NULL,
  first_seen_at TEXT NOT NULL
);

-- =============================================================================================
-- 6. (2026-09-10) The remaining 4 of "5 D1 read-hogs" found via
--    EXPLAIN QUERY PLAN (the 5th, snapshots.ts's needs-baseline lookup, was a query-SHAPE fix,
--    no schema change — see idx_snap_token_ts's own doc comment in schema.sql, migration #1
--    above). Deployed alongside #5. APPLIED.
-- =============================================================================================
CREATE INDEX IF NOT EXISTS idx_events_token_kind ON events(token_id, kind);
CREATE INDEX IF NOT EXISTS idx_snap_unpromoted ON balance_snapshots(block) WHERE finalized = 0;
CREATE INDEX IF NOT EXISTS idx_anomalies_opened_at ON anomalies(opened_at);
CREATE INDEX IF NOT EXISTS idx_alerts_outbox_ts ON alerts_outbox(ts);

-- =============================================================================================
-- 7. (2026-09-10/11) The
--    watermark-consumes-rows-not-tokens redesign. dirty_deferred tracks which tokens' collapsed
--    [from_block, to_block] interval still needs a detector pass, independently of whether the
--    underlying ingest_dirty rows have already been safely watermark-consumed. Deployed
--    2026-09-11. APPLIED.
-- =============================================================================================
CREATE TABLE IF NOT EXISTS dirty_deferred (
  token_id INTEGER PRIMARY KEY REFERENCES tokens(id),
  from_block INTEGER NOT NULL,
  to_block INTEGER NOT NULL
);

-- =============================================================================================
-- 8. (2026-09-11) Structured
--    reconciliation-window columns on integrity_incidents, letting detect-r0.ts dedup
--    r0a_divergence/r0b_divergence against an already-open identical incident by plain equality
--    instead of parsing the b1_block=/b2_block= substrings already embedded in `details`.
--    Both nullable (no DEFAULT needed on an already-populated table) — NULL for every incident
--    type other than r0a_divergence/r0b_divergence, which have no natural (b1,b2) window.
--
--    STATUS: PENDING when this entry was written — NOT YET DEPLOYED. Apply BOTH statements below
--    to the remote D1 database BEFORE deploying the release that bundles the change — same discipline as every
--    migration above, and the exact lesson #3's incident taught: migrate from the full schema.sql
--    diff, before the code that reads/writes the new columns ships.
-- =============================================================================================
ALTER TABLE integrity_incidents ADD COLUMN window_from_block INTEGER;
ALTER TABLE integrity_incidents ADD COLUMN window_to_block INTEGER;

-- =============================================================================================
-- 9. (2026-09-14) R1/R2/R3 anomalies dedup on the triggering event: two new
--    nullable columns anchor each R1/R2/R3 draft to its triggering event's own natural key
--    (trigger_tx_hash, trigger_log_index), plus the index serving the pre-insert existence probe
--    (SELECT 1 FROM anomalies WHERE token_id = ? AND rule = ? AND trigger_tx_hash = ? AND
--    trigger_log_index = ? LIMIT 1) that skips a draft when an identical row already exists. NULL
--    on every pre-migration row (never matched by that probe — same convention as
--    integrity_incidents' window_from_block/window_to_block above). R4/R5 are unaffected — they
--    already dedupe upstream, before a draft is ever built, and never populate these columns.
--
--    STATUS: PENDING — not yet applied to the remote D1 database as of this file's own commit.
--    Apply all three statements below BEFORE deploying the commit that introduces the dedup
--    existence probe (same discipline as every migration above): the probe queries
--    trigger_tx_hash/trigger_log_index unconditionally on every R1/R2/R3 draft, so those columns
--    must exist first.
-- =============================================================================================
ALTER TABLE anomalies ADD COLUMN trigger_tx_hash TEXT;
ALTER TABLE anomalies ADD COLUMN trigger_log_index INTEGER;
CREATE INDEX IF NOT EXISTS idx_anomalies_dedup ON anomalies(token_id, rule, trigger_tx_hash, trigger_log_index);

-- =============================================================================================
-- 10. (2026-09-15) events_buckets — the SECOND consumer ('materializer') of the
--    ingest_dirty queue, exactly the one this file's own "FUTURE CONSUMERS" note below (and
--    dirty_watermarks' NOTE FOR THE FUTURE in schema.sql) already anticipated. Table + index (see
--    schema.sql's own doc comment above events_buckets for the full rationale) + the
--    'materializer' watermark row, seeded at the MAX ingest_dirty.id AT MIGRATION TIME (this
--    consumer starts from "now", not the existing backlog) — the exact seeding discipline every
--    migration in this file follows: seed BEFORE the consuming code deploys, never after.
--
--    STATUS: PENDING — not yet applied to the remote D1 database as of this file's own commit.
--
--    OPERATIONAL ORDER (the operator's job — seeding discipline, same lesson as every migration above):
--      1. apply the three statements below to the remote D1 database;
--      2. deploy the code that introduces collector/src/materialize.ts (nothing calls
--         materializeTick over a live tick until the tick wiring lands, but the
--         'materializer' watermark row must already exist per the seeding rule regardless of when
--         that lands);
--      3. dump `events` (the SAME dump/command used for the R1
--         rate-contract replay — reused here for both that replay AND this backfill);
--      4. run `npx tsx collector/scripts/backfill-buckets.ts --dump <that dump> --out-dir <dir>`
--         to produce the backfill SQL files;
--      5. `wrangler d1 execute <db> --remote --file=<...>` each generated file, in order.
--
--    Overlap between the one-time backfill (step 5) and a live queue-driven materializer tick
--    running concurrently is INNOCUOUS BY CONSTRUCTION: both write the identical absolute-
--    recompute UPSERT shape for a given (token_id, bucket) — whichever write lands last simply
--    wins, and neither can ever leave a partial/incremental value the other has to reconcile.
-- =============================================================================================
CREATE TABLE IF NOT EXISTS events_buckets (
  token_id INTEGER NOT NULL REFERENCES tokens(id),
  bucket INTEGER NOT NULL,
  mint_count INTEGER NOT NULL DEFAULT 0,
  mint_amount TEXT NOT NULL DEFAULT '0',
  burn_count INTEGER NOT NULL DEFAULT 0,
  burn_amount TEXT NOT NULL DEFAULT '0',
  issue_count INTEGER NOT NULL DEFAULT 0,
  issue_amount TEXT NOT NULL DEFAULT '0',
  redeem_count INTEGER NOT NULL DEFAULT 0,
  redeem_amount TEXT NOT NULL DEFAULT '0',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (token_id, bucket)
);
CREATE INDEX IF NOT EXISTS idx_buckets_bucket ON events_buckets(bucket);
INSERT INTO dirty_watermarks (consumer, last_id)
  SELECT 'materializer', COALESCE(MAX(id), 0) FROM ingest_dirty WHERE true
  ON CONFLICT(consumer) DO NOTHING;
-- WHERE true is REQUIRED: SQLite's parser rejects INSERT...SELECT...ON CONFLICT without it
-- (upsert-vs-join ambiguity, a documented SQLite gotcha).

-- =============================================================================================
-- 11. (2026-09-15) public_token_summary + public_site_snapshot — phase 2 of the
--    SAME 'materializer' consumer as #10 above (NO new dirty_watermarks row here — this is the
--    identical consumer, not a new one; #10's own seed already covers it). Two new tables only
--    (see schema.sql's own doc comments above each for the full rationale): the per-token
--    three-axis public status row, and the single-row (id=1) rendered site index the api worker
--    reads directly. Both start empty; materializeTick's own BOOTSTRAP branch (public_token_summary
--    count = 0) populates every registry token's row in its first pass after this migration and
--    the code deploy — no backfill script needed here, unlike #10's events_buckets (this data
--    is cheap to derive from tables that already exist; there is no historical gap to fill).
--
--    STATUS: PENDING — not yet applied to the remote D1 database as of this file's own commit.
--
--    OPERATIONAL ORDER: apply the two CREATE TABLEs below to the remote D1 database BEFORE
--    deploying the code that wires materializeTick's phase 2 + index.ts's step 6b — same "migrate before deploy" discipline as every entry above.
-- =============================================================================================
CREATE TABLE IF NOT EXISTS public_token_summary (
  token_id INTEGER PRIMARY KEY REFERENCES tokens(id),
  ticker TEXT NOT NULL,
  address TEXT NOT NULL,
  state_as_of_block INTEGER,
  state_as_of_time TEXT,
  total_supply TEXT,
  treasury_balance TEXT,
  ui_multiplier TEXT,
  ledger_as_of_block INTEGER NOT NULL DEFAULT 0,
  ledger_coverage_24h TEXT NOT NULL DEFAULT 'gap' CHECK (ledger_coverage_24h IN ('complete','partial','gap')),
  ledger_coverage_7d TEXT NOT NULL DEFAULT 'gap' CHECK (ledger_coverage_7d IN ('complete','partial','gap')),
  events_24h INTEGER NOT NULL DEFAULT 0,
  events_7d INTEGER NOT NULL DEFAULT 0,
  flags TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS public_site_snapshot (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  json TEXT NOT NULL,
  as_of_time TEXT NOT NULL,
  as_of_block INTEGER NOT NULL
);

-- =============================================================================================
-- FUTURE CONSUMERS OF ingest_dirty (schema.sql's own dirty_watermarks note): any NEW
-- consumer of the ingest_dirty/dirty_watermarks queue (the materializer was the first) MUST
-- have its row seeded into dirty_watermarks (e.g. `INSERT INTO
-- dirty_watermarks (consumer, last_id) VALUES ('<new consumer>', <current max ingest_dirty
-- id at migration time>)`) AS PART OF ITS OWN MIGRATION, BEFORE that consumer's code is deployed —
-- never after. The per-tick cleanup DELETE (index.ts) removes ingest_dirty rows once id <=
-- MIN(last_id) across EVERY registered consumer; a brand-new consumer with NO row at all is
-- treated as last_id=0 by the cleanup's own MIN() aggregate over dirty_watermarks, which is
-- actually the SAFE default (nothing yet counts as "seen" for it) — the danger is the OPPOSITE
-- direction: seeding a new consumer's row too LATE, after other consumers have already advanced
-- and the cleanup has already deleted rows the new consumer never got a chance to see. Seed at
-- `last_id` = the max ingest_dirty.id at migration time (not 0) if the new consumer should start
-- from "now" rather than reprocessing the entire existing backlog.

-- =============================================================================================
-- 12. (2026-09-15) public_labels + label_reviews — human-in-the-loop labeling,
--    schema only in v1 (see schema.sql's own doc comment above each table for the full
--    rationale). The CLI and POST /__labels endpoint that would actually WRITE to these tables
--    are explicitly deferred to the first real post-calibration anomaly and
--    are NOT part of this entry — no code touches these tables yet.
--
--    STATUS: NEVER APPLIED — superseded by section 14 (2026-10-05), which creates both tables
--    in their corrected form. The statements below are commented out; see the note above them.
--
--    OPERATIONAL ORDER: none — nothing here is executable any more. Section 14 carries the
--    tables and the order in which they were actually applied.
-- =============================================================================================
-- SUPERSEDED BY SECTION 14 — the two CREATE TABLEs below are COMMENTED OUT ON PURPOSE and must
-- not be re-enabled. They were never applied (see STATUS above), and section 14 creates both
-- tables in their corrected form. Left executable they would shadow section 14 silently: both
-- use IF NOT EXISTS, so on a top-to-bottom replay THIS definition would win and section 14
-- would become a no-op, rebuilding the defective label_reviews (label_id NOT NULL, no
-- one-subject CHECK) that section 14 exists to replace. Kept verbatim as the historical record
-- of what this section declared.
-- CREATE TABLE IF NOT EXISTS public_labels (
--   id INTEGER PRIMARY KEY AUTOINCREMENT,
--   token_id INTEGER NOT NULL REFERENCES tokens(id),
--   kind TEXT NOT NULL,
--   text TEXT NOT NULL,
--   state TEXT NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','published','retracted')),
--   created_at TEXT NOT NULL,
--   published_at TEXT,
--   retracted_at TEXT,
--   retract_reason TEXT
-- );
-- CREATE TABLE IF NOT EXISTS label_reviews (
--   id INTEGER PRIMARY KEY AUTOINCREMENT,
--   label_id INTEGER NOT NULL REFERENCES public_labels(id),
--   anomaly_id INTEGER REFERENCES anomalies(id),
--   incident_id INTEGER REFERENCES integrity_incidents(id),
--   reviewer TEXT NOT NULL DEFAULT 'operator',
--   decision TEXT NOT NULL CHECK (decision IN ('approve','reject','retract','resolve_incident')),
--   reason TEXT NOT NULL,
--   decided_at TEXT NOT NULL
-- );

-- =============================================================================================
-- 13. (2026-09-16) tokens.last_snapshot_ts — denormalizes each token's own latest
--    balance_snapshots.ts, killing snapshots.ts's per-tick ~216-D1-statement floor (one ungrouped
--    `SELECT MAX(ts) WHERE token_id = ?` PER REGISTRY TOKEN, batched, every tick, regardless of
--    how many were actually due — see schema.sql's own comment on this column, and
--    idx_snap_token_ts's comment, for the full before/after account). `takeSnapshots` (snapshots.ts)
--    is this column's only writer, always in the SAME db.batch() as the snapshot row's own INSERT.
--
--    The backfill below is a ONE-SHOT, OFFLINE correlated UPDATE over a sub-200-row table — not
--    the per-tick hot-path shape idx_snap_token_ts's own comment (and the history above) warns
--    against; that lesson is about the repeated per-tick loop this migration exists to retire, not
--    a single backfill run once at migration time. Pre-existing rows with no snapshot history at
--    all correctly backfill to NULL ("never snapshotted" — the same meaning a missing MAX(ts) row
--    always had).
--
--    STATUS: PENDING — not yet applied to the remote D1 database as of this file's own commit.
--
--    OPERATIONAL ORDER: apply BOTH statements below to the remote D1 database, in order, BEFORE
--    deploying the code that reads/writes tokens.last_snapshot_ts — same
--    "migrate before deploy" discipline as every entry above. `STALE_REFRESH_CAP_TOKENS`'s raise
--    (16 -> 33, index.ts) ships in the SAME deploy and depends on the floor this migration enables
--    cutting — it must not go out ahead of this migration.
-- =============================================================================================
ALTER TABLE tokens ADD COLUMN last_snapshot_ts TEXT;
UPDATE tokens SET last_snapshot_ts = (SELECT MAX(ts) FROM balance_snapshots WHERE token_id = tokens.id);

-- =============================================================================================
-- 14. (2026-10-05) public_labels + label_reviews — created for the first time, with the CORRECTED
--    label_reviews definition. Section 12 declared these tables but was never applied, because
--    nothing wrote to them until the operator review tool existed. Building that tool exposed a
--    real defect in the declared shape: `label_id` was NOT NULL, yet the only path that closes an
--    r0a/r0b divergence incident involves no label at all — so every closure would have had to
--    invent a label row that means nothing, padding the audit trail with fiction to satisfy a
--    constraint. Because both tables were still absent in production, they are created correct
--    rather than migrated: `label_id` is nullable and a CHECK states the real rule — a label
--    decision carries a label, an incident closure carries an incident, and neither can be filed
--    as the other.
--
--    STATUS: APPLIED 2026-10-05 to the remote D1 database. This section, not 12, is the authoritative
--    definition of both tables; schema.sql matches it.
-- =============================================================================================
CREATE TABLE IF NOT EXISTS public_labels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_id INTEGER NOT NULL REFERENCES tokens(id),
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','published','retracted')),
  created_at TEXT NOT NULL,
  published_at TEXT,
  retracted_at TEXT,
  retract_reason TEXT
);
CREATE TABLE IF NOT EXISTS label_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  label_id INTEGER REFERENCES public_labels(id),
  anomaly_id INTEGER REFERENCES anomalies(id),
  incident_id INTEGER REFERENCES integrity_incidents(id),
  reviewer TEXT NOT NULL DEFAULT 'operator',
  decision TEXT NOT NULL CHECK (decision IN ('approve','reject','retract','resolve_incident')),
  reason TEXT NOT NULL,
  decided_at TEXT NOT NULL,
  CHECK (
    (CASE WHEN label_id IS NOT NULL THEN 1 ELSE 0 END)
      + (CASE WHEN anomaly_id IS NOT NULL THEN 1 ELSE 0 END)
      + (CASE WHEN incident_id IS NOT NULL THEN 1 ELSE 0 END) = 1
    AND (CASE WHEN decision = 'resolve_incident' THEN 1 ELSE 0 END)
      = (CASE WHEN incident_id IS NOT NULL THEN 1 ELSE 0 END)
  )
);

-- 14b. (2026-10-05, same day) HISTORY ONLY — this section contains NO executable statement, and
--    must not be given one. The CHECK in 14 above is already the final, authoritative definition;
--    it REPLACES the one first written that day, which required a label for every approve/reject.
--    That was true of a decision about a label but not of a reading recorded against a detector
--    anomaly — a third subject neither it nor the original schema accounted for — so it rejected
--    the review tool's first real write. The rule is "exactly ONE subject per review", and
--    resolve_incident is exactly the incident case.
--
--    At the console that day the correction was applied by dropping and recreating the table,
--    which was safe only because label_reviews was still empty (verified 0 rows, twice, before
--    the drop). The DROP statement is deliberately NOT kept here. A migration file is replayed
--    top to bottom: a DROP after the CREATE would leave every replay with no table at all, and
--    run against a database that has accumulated reviews it would destroy the audit trail these
--    rows exist to provide. Recreating label_reviews on a populated database is a manual
--    operation, done only after copying the rows out.

-- =============================================================================================
-- 15. (2026-10-05) idx_incidents_type_id — serves the paid /api/v1/incidents feed, which now
--    filters `WHERE type IN (...) ORDER BY id DESC LIMIT n` (integrity types by default). No
--    existing index leads with `type`, so without this the 2 integrity rows among ~8,640 are
--    found by scanning past every collector_error row, a cost that grows with the table.
--    A plain additive index: nothing is created, dropped or rewritten, and replaying it is a no-op.
--
--    STATUS: APPLIED 2026-10-05 to the remote D1 database (built over 8,642 existing rows), before
--    the code that pins it with INDEXED BY was deployed.
-- =============================================================================================
CREATE INDEX IF NOT EXISTS idx_incidents_type_id ON integrity_incidents(type, id);

-- =============================================================================================
-- 16. (2026-10-05) Interface data layer: Chainlink price annotation on snapshots, price/history/
--    activity columns on the public summary, the daily site rollup and the frozen weekly
--    reports. Purely additive: new nullable or defaulted columns and two new tables.
--
--    The ALTERs are not replayable (a second run fails with "duplicate column"), so apply this
--    section once, and treat a duplicate-column error on one statement as "that statement is
--    already applied".
--
--    STATUS: APPLIED. Apply to the remote D1 database BEFORE deploying the collector
--    code that writes these columns.
-- =============================================================================================
ALTER TABLE balance_snapshots ADD COLUMN price_answer TEXT;
ALTER TABLE balance_snapshots ADD COLUMN price_decimals INTEGER;
ALTER TABLE balance_snapshots ADD COLUMN price_updated_at INTEGER;
ALTER TABLE balance_snapshots ADD COLUMN price_paused INTEGER;
ALTER TABLE public_token_summary ADD COLUMN price_answer TEXT;
ALTER TABLE public_token_summary ADD COLUMN price_decimals INTEGER;
ALTER TABLE public_token_summary ADD COLUMN price_updated_at INTEGER;
ALTER TABLE public_token_summary ADD COLUMN price_paused INTEGER;
ALTER TABLE public_token_summary ADD COLUMN supply_7d_ago TEXT;
ALTER TABLE public_token_summary ADD COLUMN supply_30d_ago TEXT;
ALTER TABLE public_token_summary ADD COLUMN issues_24h INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public_token_summary ADD COLUMN redeems_24h INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public_token_summary ADD COLUMN net_supply_24h TEXT NOT NULL DEFAULT '0';
ALTER TABLE public_token_summary ADD COLUMN issues_7d INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public_token_summary ADD COLUMN redeems_7d INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public_token_summary ADD COLUMN net_supply_7d TEXT NOT NULL DEFAULT '0';
CREATE TABLE IF NOT EXISTS public_site_daily (
  day TEXT PRIMARY KEY,
  total_usd REAL NOT NULL,
  priced_tokens INTEGER NOT NULL,
  measured_7d INTEGER NOT NULL,
  grew_7d INTEGER NOT NULL,
  shrank_7d INTEGER NOT NULL,
  flat_7d INTEGER NOT NULL,
  as_of_time TEXT NOT NULL,
  as_of_block INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS public_weekly_reports (
  week TEXT PRIMARY KEY,
  json TEXT NOT NULL,
  closing_block INTEGER NOT NULL,
  ledger_complete INTEGER NOT NULL CHECK (ledger_complete IN (0,1)),
  frozen_at TEXT NOT NULL,
  supersedes TEXT
);

-- =============================================================================================
-- 17. (2026-10-05) tokens.r0_pending_block: the block of a snapshot whose R0 reconciliation has
--    not run yet. takeSnapshots sets it with every snapshot and the detector loop clears it once
--    R0 has actually reconciled, so a deferred check (ledger behind the snapshot) is retried on
--    every later tick instead of only when the token happens to see new events.
--
--    The ALTER is not replayable (a second run fails with "duplicate column"), so apply this
--    section once. The backfill UPDATE is idempotent: it queues one reconciliation of each
--    token's latest snapshot, which is harmless to repeat.
--
--    STATUS: APPLIED. Apply to the remote D1 database BEFORE deploying the collector
--    code that writes this column.
-- =============================================================================================
ALTER TABLE tokens ADD COLUMN r0_pending_block INTEGER;
UPDATE tokens SET r0_pending_block = (SELECT MAX(block) FROM balance_snapshots WHERE token_id = tokens.id) WHERE last_snapshot_ts IS NOT NULL;

-- =============================================================================================
-- 18. (2026-10-06) Permanent full-history proof and daily series. token_history_proof holds the
--    hourly reconciliation of every token's whole mint and burn history against its newest
--    snapshot at or below the token's ledger watermark. chain_days, token_days, public_token_series and public_site_series carry the daily
--    series since launch. The last statement seeds token_days from existing snapshots (the first
--    snapshot of each token and UTC day), a one-time scan of balance_snapshots.
--    idx_weekly_reports_supersedes keeps the report page's corrections lookup a seek.
--    Purely additive: new tables and one new index, and every statement in this section is
--    replayable.
--
--    STATUS: APPLIED 2026-10-07 to the remote D1 database, before the collector code that
--    writes these tables was deployed.
-- =============================================================================================
CREATE TABLE IF NOT EXISTS token_history_proof (
  token_id INTEGER PRIMARY KEY REFERENCES tokens(id),
  snap_block INTEGER NOT NULL,
  net TEXT,
  total_supply TEXT NOT NULL,
  diff TEXT,
  status TEXT NOT NULL CHECK (status IN ('match','mismatch','ledger-behind')),
  checked_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS chain_days (
  day TEXT PRIMARY KEY,
  block INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS token_days (
  token_id INTEGER NOT NULL REFERENCES tokens(id),
  day TEXT NOT NULL,
  ui_multiplier TEXT,
  price_answer TEXT,
  price_decimals INTEGER,
  price_paused INTEGER,
  PRIMARY KEY (token_id, day)
);
CREATE TABLE IF NOT EXISTS public_token_series (
  token_id INTEGER PRIMARY KEY REFERENCES tokens(id),
  json TEXT NOT NULL,
  built_day TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS public_site_series (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  json TEXT NOT NULL,
  built_day TEXT NOT NULL
);
INSERT OR IGNORE INTO token_days (token_id, day, ui_multiplier, price_answer, price_decimals, price_paused)
  SELECT token_id, substr(ts, 1, 10), ui_multiplier, price_answer, price_decimals, price_paused
  FROM balance_snapshots
  WHERE id IN (SELECT MIN(id) FROM balance_snapshots GROUP BY token_id, substr(ts, 1, 10));
CREATE INDEX IF NOT EXISTS idx_weekly_reports_supersedes ON public_weekly_reports(supersedes);

-- =============================================================================================
-- 19. (2026-10-13) robinhood_list_check: state of the once-a-day comparison of the registry with
--    Robinhood's official Stock Token list (robinhood-list.ts): the last UTC day checked, the
--    consecutive failed days, whether the failure alert went out, and the fingerprints of the
--    findings already alerted. Singleton row (id = 1). Purely additive and replayable.
--
--    STATUS: PENDING. Apply to the remote D1 database BEFORE deploying the collector code that
--    reads it. Without the table the check fails on its first statement every tick and is logged
--    and skipped (it never affects the rest of the tick), so nothing breaks, but nothing is checked.
-- =============================================================================================
CREATE TABLE IF NOT EXISTS robinhood_list_check (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_check_day TEXT NOT NULL,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  failure_alerted INTEGER NOT NULL DEFAULT 0,
  open_findings TEXT NOT NULL DEFAULT '[]',
  last_ok_at TEXT
);

-- =============================================================================================
-- 20. (2026-10-15) public_status_daily and robinhood_token_multipliers. public_status_daily holds
--    one row per UTC day for the /status page (status-daily.ts writes it at the end of every
--    tick). robinhood_token_multipliers holds Robinhood's published current and pending
--    multiplier for each registry token, written by the daily token list check
--    (robinhood-list.ts) and compared with the on-chain uiMultiplier on the token page. The two
--    INSERTs fill public_status_daily from ticks and integrity_incidents for every day already
--    recorded: one scan of each table. They recompute every day from scratch, so running them
--    again simply re-syncs the counters. Every statement in this section is replayable.
--
--    The same statements, with section 19's table, are in 2026-10-status-and-multipliers.sql,
--    which is the file to run (test/migration-replay.test.ts keeps the two identical).
--
--    STATUS: PENDING. Apply AFTER deploying the collector code that writes these tables, so the
--    backfill counts every tick up to the moment it runs and the collector counts every tick
--    after it. Before the tables exist the collector logs the failed write and carries on, the
--    status page says its data is not available yet and token pages leave out the multiplier
--    comparison.
-- =============================================================================================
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

-- =============================================================================================
-- 21. (2026-10-15) collector_leases: the lease that keeps an overlapping tick (the cron tick and
--    the relay-triggered /__tick ~20 s later) out of the detector section while another tick is
--    running it (detector-lock.ts). Without it both ticks ran R0 on the same pending tokens and
--    could open duplicate rows. One row per lease name, expiring after 5 minutes.
--
--    The same statement is in 2026-10-detector-lock.sql, which is the file to run
--    (test/migration-replay.test.ts keeps the two identical). Replayable.
--
--    STATUS: PENDING. Apply before or after deploying the collector code that uses it: without the
--    table the collector logs "detector lock unavailable" in the tick note and runs its detectors
--    unlocked, as before.
-- =============================================================================================
CREATE TABLE IF NOT EXISTS collector_leases (
  name TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- =============================================================================================
-- 22. (2026-10-15) collector_meta: small key/value state of the collector. Its first key,
--    'registry_hash', lets a cold isolate skip the full registry re-seed (one upsert per token,
--    ~196 statements, every token row rewritten) when the compiled registry is the one the seed
--    last wrote. A changed registry still seeds and still opens its rebaseline incidents.
--
--    The same statement is in 2026-10-registry-seed-hash.sql, which is the file to run
--    (test/migration-replay.test.ts keeps the two identical). Replayable.
--
--    STATUS: PENDING. Apply before or after deploying the collector code that uses it: without the
--    table the collector re-seeds on every cold isolate, as before.
-- =============================================================================================
CREATE TABLE IF NOT EXISTS collector_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- =============================================================================================
-- 23. (2026-10-30) history_backfill: one row per token whose pre-listing history the collector
--    loads by itself (history-backfill.ts): queued, loaded, verifying, done or manual. Every token present
--    when the table is created is marked done, since its history was loaded by hand.
--
--    The same statements are in 2026-10-history-backfill.sql, which is the file to run
--    (test/migration-replay.test.ts keeps the two identical). Replayable.
--
--    STATUS: APPLIED 2026-11-05, before the collector deploy that uses it.
-- =============================================================================================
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

-- =============================================================================================
-- 24. (2026-11-05) mcp_usage: daily use counts of the MCP server at /mcp (api/src/mcp): one row per
--    day, method, tool, client name, user-agent product and outcome, with a count. No wallet, no
--    input, no IP.
--
--    The same statement is in 2026-11-mcp-usage.sql, which is the file to run
--    (test/migration-replay.test.ts keeps the two identical). Replayable.
--
--    STATUS: PENDING. Apply BEFORE the api deploy that writes it.
-- =============================================================================================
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

-- =============================================================================================
-- 25. (2026-11-09) idx_anomalies_rule_state: the api reads the unresolved R2 mints (rule 'R2',
--    state detected, needs_review or confirmed) on every home render for the Minters pill.
--
--    The same statement is in 2026-11-anomalies-rule-state.sql, which is the file to run
--    (test/migration-replay.test.ts keeps the two identical). Replayable.
--
--    STATUS: PENDING. Apply BEFORE the api deploy that reads it.
-- =============================================================================================
CREATE INDEX IF NOT EXISTS idx_anomalies_rule_state ON anomalies(rule, state);

-- =============================================================================================
-- 26. (2026-11-18) control_events: the events of Robinhood's role registry that record a power
--    being used (Blocked, Unblocked, Paused, Unpaused, Upgraded, RoleGranted, RoleRevoked), read
--    every tick through HyperSync (collector/src/control-read.ts).
--
--    The same statements are in 2026-11-control-events.sql, which is the file to run
--    (test/migration-replay.test.ts keeps the two identical). Replayable.
--
--    STATUS: PENDING. Apply BEFORE the collector deploy that reads the registry.
-- =============================================================================================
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

-- =============================================================================================
-- 27. (2026-12-17) multiplier_events: the multiplier changes of the registry's tokens
--    (UIMultiplierUpdated, UIMultiplierUpdateCancelled, MultiplierUpdated), read in the same
--    HyperSync request as the role registry (collector/src/control-read.ts).
--
--    The same statement is in 2026-12-multiplier-events.sql, which is the file to run
--    (test/migration-replay.test.ts keeps the two identical). Replayable.
--
--    STATUS: PENDING. Apply BEFORE the collector deploy that reads multiplier events.
-- =============================================================================================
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
