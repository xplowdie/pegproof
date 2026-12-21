CREATE TABLE IF NOT EXISTS tokens (
  id INTEGER PRIMARY KEY,
  address TEXT NOT NULL UNIQUE,
  ticker TEXT NOT NULL,
  decimals INTEGER NOT NULL,
  emission_mechanism TEXT NOT NULL,
  treasury_addresses TEXT NOT NULL,
  redemption_addresses TEXT,
  last_snapshot_ts TEXT,
  r0_pending_block INTEGER
);
/* redemption_addresses (tokens, above) separates emission ("issued from",
   treasury_addresses) from redemption ("redeemed through") roles — previously mixed into
   treasury_addresses. Nullable (matches the REMOTE MIGRATION this column requires: ALTER TABLE
   tokens ADD COLUMN redemption_addresses TEXT cannot add a NOT NULL column without a DEFAULT on
   an already-populated table) — seedTokens' UPSERT fills it on every REGISTRY-driven write
   regardless, same as treasury_addresses. NOTE: schema.test.ts's loader splits this file on bare
   semicolons and collapses all whitespace/newlines to single spaces before exec — an inline
   line comment inside a multi-line CREATE TABLE would swallow everything after it (including
   subsequent columns) once newlines are gone, so every comment in this file must be a block
   comment, never a line comment, and must never itself contain a bare semicolon character. */
/* last_snapshot_ts (tokens, above) denormalizes each token's own
   latest balance_snapshots.ts, killing snapshots.ts's per-tick ~216-D1-statement floor — one
   ungrouped `SELECT MAX(ts) WHERE token_id = ?` PER REGISTRY TOKEN, batched via db.batch(), every
   tick, regardless of how many tokens were actually due (see idx_snap_token_ts's own comment
   below for that query shape's history). Replaced by a single `SELECT id, last_snapshot_ts FROM
   tokens WHERE id IN (...)` per <=100-token chunk. NULL means exactly what a missing MAX(ts) row
   meant before: "never snapshotted" — takeSnapshots' needsBaseline/staleness logic consumes this
   column identically to how it consumed MAX(ts). Nullable for the same reason
   redemption_addresses is: an ALTER TABLE ADD COLUMN on an already-populated remote table can't
   carry a NOT NULL without a DEFAULT. Written in the SAME db.batch() as each snapshot row's own
   INSERT (takeSnapshots, snapshots.ts) — takeSnapshots is this column's only writer, so it can
   never drift from balance_snapshots' own true per-token MAX(ts). The one-time backfill for
   pre-existing rows (`UPDATE tokens SET last_snapshot_ts = (SELECT MAX(ts) FROM balance_snapshots
   WHERE token_id = tokens.id)`) lives in the migration only (collector/migrations/2026-09-
   remote-applied.sql) — a single correlated UPDATE over a sub-200-row table is not the per-tick
   hot-path shape the idx_snap_token_ts comment below warns against — that lesson is about the tick's own repeated
   per-token loop, not a one-shot offline backfill. */
/* r0_pending_block (tokens, above) is the block of the token's latest snapshot whose R0
   supply-vs-ledger reconciliation has not run yet, NULL when nothing is pending. takeSnapshots
   sets it in the SAME db.batch() as every snapshot INSERT (so each new snapshot owes exactly one
   reconciliation). The detector loop (index.ts) picks up every token with a pending block the
   ledger cursor already covers, oldest first, and clears it only after runR0 returned something
   other than 'ledger-behind' - and only while the value is still <= the cursor it ran against, so
   a newer snapshot's pending block is never wiped. This is what lets a quiet token (no new events,
   no new snapshot) still get its deferred reconciliation once ingest catches up, and lets a
   budget-stopped loop resume next tick instead of dropping the unreached tokens. Nullable for the
   same reason last_snapshot_ts is. The one-time backfill lives in the migration only. */
CREATE TABLE IF NOT EXISTS cursors (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_block INTEGER NOT NULL,
  last_block_hash TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_id INTEGER NOT NULL REFERENCES tokens(id),
  block INTEGER NOT NULL,
  block_hash TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  log_index INTEGER NOT NULL,
  from_addr TEXT NOT NULL,
  to_addr TEXT NOT NULL,
  value TEXT NOT NULL,
  kind TEXT NOT NULL,
  UNIQUE (tx_hash, log_index)
);
CREATE INDEX IF NOT EXISTS idx_events_token_block ON events(token_id, block);
/* Serves detect-rules.ts's R1 history lookup (SELECT
   value, tx_hash, log_index FROM events WHERE token_id = ? AND kind = ?, run once per DISTINCT
   event kind among a token's new events every tick that token is active) - d1 insights: 480k
   reads/1215 calls, eff=0.22 (idx_events_token_block above serves the token_id predicate but
   every row for that token, of every kind, still has to be visited and its kind column checked
   post-lookup - confirmed via local EXPLAIN QUERY PLAN: "SEARCH ... USING INDEX
   idx_events_token_block (token_id=?)" before this index, "SEARCH ... USING INDEX
   idx_events_token_kind (token_id=? AND kind=?)" after - the kind predicate folds into the index
   seek itself). `block` deliberately NOT included (unlike a (token_id, kind,
   block) index) - this query has no block predicate or ORDER BY, so a third column would add
   write cost and index size with zero benefit to the query being fixed - R3/R5's own event queries
   (which DO filter/order by block) are untouched by this change and keep using
   idx_events_token_block. Write cost: +1 index entry per event (~12k/day at current volume,
   estimated) - trivial next to this table's insert rate. */
CREATE INDEX IF NOT EXISTS idx_events_token_kind ON events(token_id, kind);
/* Production incident (critical): a queue of "token X has newly-ingested events in
   [from_block, to_block] that the tick's own detector loop hasn't seen yet" markers, written by
   writeChunk (ingest.ts) in the SAME db.batch as the events/cursor write it belongs to -
   regardless of which caller invoked writeChunk. Before this table existed, runTick derived its
   detector-input token/event set purely from THIS TICK'S OWN ingest() call range, which left
   R1/R2/R3/R5 completely blind whenever ingestion actually happened via the /__ingest relay's
   POST -> writeChunk path instead (production: this was happening on every relay-driven catch-up
   - R0/R4 kept working since they query balance_snapshots/events directly, independent of any
   passed-in event list). UNIQUE (token_id, from_block) makes the INSERT OR IGNORE / ON CONFLICT
   genuinely idempotent per (token, chunk) - a retried/duplicate writeChunk call for the same
   chunk marks nothing new (an OVERLAPPING-but-wider chunk, same from_block: see writeChunk's own
   doc comment for the ON CONFLICT DO UPDATE that widens to_block rather than discarding it).

   Watermark redesign: consumption used to be DELETE-after-success,
   scoped per (token_id, from_block <= the max this call's own read actually saw) - correct for
   ONE consumer, but the materializer is a second consumer, and two independent DELETE-
   after-success consumers over the SAME rows would starve each other (whichever runs second finds
   its rows already gone). Redesigned as a per-CONSUMER watermark instead: every row gets a
   monotonically increasing `id` (this table's own insertion order, stable regardless of which
   (token_id, from_block) it carries) - a consumer reads `id > <its own last_id in
   dirty_watermarks>`, and rows are physically deleted only once EVERY registered consumer's
   watermark has passed them (see index.ts's detector-loop comment for the exact read/advance/
   cleanup sequence and its documented limits vs. the old per-token DELETE's granularity). */
CREATE TABLE IF NOT EXISTS ingest_dirty (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_id INTEGER NOT NULL REFERENCES tokens(id),
  from_block INTEGER NOT NULL,
  to_block INTEGER NOT NULL,
  UNIQUE (token_id, from_block)
);
/* One row per ingest_dirty CONSUMER ('detectors' and 'materializer'). `last_id` is the highest ingest_dirty.id this consumer has fully, successfully
   processed - rows with id <= every registered consumer's last_id are eligible for physical
   deletion (index.ts's bounded per-tick cleanup). Missing row for a consumer == last_id 0 (has
   never advanced) - correct default: on a fresh/just-migrated table there is nothing yet to have
   missed.

   NOTE FOR THE FUTURE: any NEW consumer of the
   ingest_dirty queue (as the materializer was) MUST get
   its own row SEEDED into this table AT MIGRATION TIME, BEFORE that consumer's code is deployed -
   never after. The cleanup DELETE (index.ts) removes ingest_dirty rows once id <= MIN(last_id)
   across EVERY registered consumer - a brand-new consumer that hasn't been seeded yet is invisible
   to that MIN() entirely (not the same as last_id=0 for a consumer whose ROW EXISTS) - if its code
   deploys first and only gets seeded later, the OTHER consumers' cleanup will have already deleted
   rows the new consumer never got a chance to see, a silent, permanent data loss for it. Seed at
   `last_id` = the max ingest_dirty.id AT MIGRATION TIME (not 0) if the new consumer should start
   from "now" rather than reprocessing the entire existing backlog - see
   collector/migrations/2026-09-remote-applied.sql's own closing note for the exact statement
   shape. */
CREATE TABLE IF NOT EXISTS dirty_watermarks (
  consumer TEXT PRIMARY KEY,
  last_id INTEGER NOT NULL DEFAULT 0
);
/* Fixes a real production defect in
   the watermark-based consumption above. `dirty_watermarks.last_id` used to advance only up to
   "just before the first still-deferred row" whenever ANY token was deferred this tick - in a
   saturated queue (arrivals keeping pace with or exceeding drain rate) this measurably converged
   on advancing only ~1 cap's worth of rows per tick REGARDLESS of the cap's exact shape (token-
   level or row-level - both share the same structural flaw), and a token's collapsed
   [min(from_block), max(to_block)] range WIDENED on every subsequent attempt (always starting from
   the oldest still-unread row for it) - since R0/R1/R2/R3 don't dedupe, this re-examined and
   re-drafted anomalies for the SAME already-seen events on every retry, inflating anomaly counts
   with reprocessing artifacts rather than genuine signal (this accounts for the
   "5,687 R1 signalings" figure).

   The fix separates two concerns this table used to conflate: "has this ingest_dirty row's DATA
   been safely captured so it's never lost" (the queue watermark above, which now ALWAYS advances
   to the max id read this tick, unconditionally - see index.ts's own doc comment) from "has some
   token's accumulated interval actually been examined by the detector loop yet" (THIS table). A
   token whose interval isn't selected for full detector processing in a given tick (index.ts's own
   DIRTY_TOKENS_PER_TICK cap, now purely a detector-loop budget with zero effect on the watermark)
   gets its [from_block, to_block] UPSERTed here instead - its underlying ingest_dirty rows are
   still safely cleaned up via the unconditional watermark advance, since their data now lives here.
   A token successfully run through the detector loop deletes its own row here (no-op if it never
   had one). Because a token's entry here is deleted the moment it's actually processed, and any
   LATER entry can only be built from rows with a STRICTLY HIGHER id (past the now-unconditional
   watermark), the SAME block range can never be examined twice - the structural guarantee the old
   design lacked. PK is `token_id` (one row per token, at most `REGISTRY.length` rows total -
   bounded, small, no cleanup mechanism of its own needed the way ingest_dirty has). */
CREATE TABLE IF NOT EXISTS dirty_deferred (
  token_id INTEGER PRIMARY KEY REFERENCES tokens(id),
  from_block INTEGER NOT NULL,
  to_block INTEGER NOT NULL
);
/* The SECOND consumer of the ingest_dirty queue (the 'materializer'
   row in dirty_watermarks above, seeded at migration time per the seeding rule in the NOTE FOR THE
   FUTURE above). DERIVED, not incremental - every write is an ABSOLUTE recompute of the touched bucket(s)
   from `events`, never an increment on top of a prior value - idempotent, crash-safe, and immune
   to replay/reprocessing of the same ingest_dirty range (unlike R1-R3's own anomaly drafting,
   which is documented-ly NOT immune to that - see anomalies' own dedup-on-reprocessing comment
   above). `bucket = floor(block/BUCKET_BLOCKS)`, BUCKET_BLOCKS=36_000 (~1h nominal at this chain's
   ~0.1s/block design) - the nominal is honest, not exact: the measured rate is ~35.1k blocks/h
   (29.5k-39.7k across hourly samples), so a real "hour"
   bucket can run short or long - the exact edges are published downstream (see
   public_token_summary), never silently assumed to be exactly 36,000 blocks wide. Amounts are
   bigint TEXT, summed ONLY in code (collector/src/materialize.ts's groupEventsIntoBuckets) - never
   SUM()'d in SQL, the same discipline as every other bigint column in this schema. Write volume:
   roughly 200-400 UPSERTs/day in steady state (buckets touched per materializer tick x ticks/day),
   plus a ONE-TIME backfill of roughly 3-4k rows (scripts/backfill-buckets.ts) the first time this
   table is populated - never repeated after that. */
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
/* Serves public_token_summary's boundary query (a bucket-LED range scan across every
   token for a given window of buckets) - the table's own PRIMARY KEY (token_id, bucket) is
   token-led and doesn't serve that access pattern. */
CREATE INDEX IF NOT EXISTS idx_buckets_bucket ON events_buckets(bucket);
CREATE TABLE IF NOT EXISTS balance_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_id INTEGER NOT NULL REFERENCES tokens(id),
  ts TEXT NOT NULL,
  block INTEGER NOT NULL,
  block_hash TEXT NOT NULL,
  treasury_balance TEXT,
  total_supply TEXT NOT NULL,
  ui_multiplier TEXT,
  is_baseline INTEGER NOT NULL DEFAULT 0,
  finalized INTEGER NOT NULL DEFAULT 0,
  /* Chainlink price annotation, read at the same block as the supply above. NULL when the token
     has no verified feed or the read failed - a missing price never blocks a supply row. */
  price_answer TEXT,
  price_decimals INTEGER,
  price_updated_at INTEGER,
  price_paused INTEGER
);
CREATE INDEX IF NOT EXISTS idx_snap_token_block ON balance_snapshots(token_id, block);
/* Serves snapshots.ts's needs-baseline lookup - originally added for the query's ORIGINAL shape
   (SELECT token_id, MAX(ts) ... GROUP BY token_id), which turned out to defeat SQLite's min/max
   index optimization (that optimization applies only to an UNGROUPED aggregate - see the
   restructuring described below) and kept scanning every row per token regardless of this index (d1 insights:
   1.12M reads/109 calls, eff~0.01, ~10.3k rows/call, growing with the table). The query itself was restructured (snapshots.ts) into one ungrouped `SELECT MAX(ts) WHERE
   token_id = ?` per token, batched via db.batch() - THIS index is what makes each of those
   individual seeks fast - no schema change was needed for this fix, only the query shape.
   SUPERSEDED as a per-tick hot path: the per-token MAX(ts) batch
   described above is gone, replaced by tokens.last_snapshot_ts (see that column's own comment) -
   this index is no longer read every tick. Kept because the migration's one-shot backfill
   (`UPDATE tokens SET last_snapshot_ts = (SELECT MAX(ts) FROM balance_snapshots WHERE token_id =
   tokens.id)`) still benefits from it, and dropping a live index is its own separate, unrequested
   change. */
CREATE INDEX IF NOT EXISTS idx_snap_token_ts ON balance_snapshots(token_id, ts);
/* Serves index.ts's per-tick "which tokens got a fresh snapshot THIS tick" read (SELECT
   DISTINCT token_id FROM balance_snapshots WHERE ts = ?) - no token_id predicate at all, so
   neither existing balance_snapshots index (both token_id-led) helps - this was a full table
   scan every tick (d1 insights: ~1.2k rows scanned/call). */
CREATE INDEX IF NOT EXISTS idx_snap_ts ON balance_snapshots(ts);
/* Partial index over rows with finalized = 0. The collector writes every row finalized = 1 (see
   takeSnapshots), so it stays empty and costs nothing on write. Nothing reads it. It is applied
   remotely and stays until a migration drops it. */
CREATE INDEX IF NOT EXISTS idx_snap_unpromoted ON balance_snapshots(block) WHERE finalized = 0;
/* Dedup on reprocessing: R1/R2/R3 anchor
   each anomaly to its triggering event via (trigger_tx_hash, trigger_log_index). A crash-window
   reprocess of the same dirty range re-derives the same draft, and the insert path skips it when
   an identical (token_id, rule, trigger_tx_hash, trigger_log_index) row exists. NULL on
   pre-migration rows (never matched by the dedup check — same convention as integrity_incidents'
   window columns). Write cost: zero extra rows, the two columns ride the existing insert. */
CREATE TABLE IF NOT EXISTS anomalies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_id INTEGER NOT NULL REFERENCES tokens(id),
  opened_at TEXT NOT NULL,
  window_from_block INTEGER NOT NULL,
  window_to_block INTEGER NOT NULL,
  rule TEXT NOT NULL,
  magnitude TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'detected',
  explanation TEXT NOT NULL DEFAULT '',
  trigger_tx_hash TEXT,
  trigger_log_index INTEGER
);
/* Serves index.ts's per-tick "what review anomalies opened THIS tick" read (composeTickAlerts:
   SELECT token_id, rule, explanation FROM anomalies WHERE opened_at = ? AND state =
   'needs_review') - this table had NO index at all until now, so every call was a full table scan
   (d1 insights: 300k reads/85 calls, ~3.5k rows/call) - same shape and same fix as
   integrity_incidents' idx_incidents_opened_at (defined further below), the identical "what opened
   THIS tick" pattern on the sibling table. Write cost: one index entry per anomaly row (R1-R5's own
   insert rate) - unmeasured but expected low next to this table's role (shadow-phase detector
   output, not a hot write path). */
CREATE INDEX IF NOT EXISTS idx_anomalies_opened_at ON anomalies(opened_at);
/* Serves the R1/R2/R3 dedup-on-reprocessing existence probe above (one SELECT per NEW draft:
   token_id, rule, trigger_tx_hash, trigger_log_index all as equality predicates) — without this
   index that probe is a full table scan per draft. Pre-migration rows have both trigger columns
   NULL, which never matches (SQLite NULL != NULL), so this index costs nothing extra to maintain
   for them and simply isn't consulted for their rows. */
CREATE INDEX IF NOT EXISTS idx_anomalies_dedup ON anomalies(token_id, rule, trigger_tx_hash, trigger_log_index);
/* (rule, state): no query in this repository reads anomalies by rule and state any more, so this index
   only costs one entry per anomaly row. Dropping it takes a migration. */
CREATE INDEX IF NOT EXISTS idx_anomalies_rule_state ON anomalies(rule, state);
CREATE TABLE IF NOT EXISTS integrity_incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_id INTEGER REFERENCES tokens(id),
  opened_at TEXT NOT NULL,
  type TEXT NOT NULL,
  details TEXT NOT NULL,
  resolved INTEGER NOT NULL DEFAULT 0,
  window_from_block INTEGER,
  window_to_block INTEGER
);
/* window_from_block/window_to_block (REMOTE
   MIGRATION: two ALTER TABLE integrity_incidents ADD COLUMN statements, one per column, both
   INTEGER and nullable - no DEFAULT needed on an already-populated table - see collector/migrations/2026-09-remote-applied.sql for
   the exact statements, kept out of this comment to avoid a bare semicolon here). Populated by
   detect-r0.ts's r0a_divergence/r0b_divergence inserts
   with the reconciled (B1.block, B2.block) pair, structured columns instead of parsing the
   b1_block=/b2_block= substrings already embedded in `details` - lets the dedup check (same
   token_id, type, AND window, still unresolved -> skip a duplicate insert - the GME 8168/8169 pair was exactly this, a migration
   causing the SAME window to be flagged twice) use plain equality instead of fragile string
   matching. Left NULL for every other incident type (rebaseline, collector_error) - they have no
   natural (b1,b2) reconciliation window. */
/* Serves TWO hot per-write/per-tick paths, both previously full table scans against a table
   with NO index at all (d1 insights: the top consumer overall, ~976k cumulative reads):
     1. snapshots.ts's collector_error auto-resolve UPDATE, run on EVERY successful snapshot
        write (UPDATE integrity_incidents SET resolved=1 WHERE token_id=? AND
        type='collector_error' AND resolved=0 AND details NOT LIKE ? - ~1,380 rows scanned/call).
     2. snapshots.ts's rebaseline-incident lookup, run once per tick over the tick's active
        tokens (SELECT id, token_id, opened_at FROM integrity_incidents WHERE type='rebaseline'
        AND resolved=0 AND token_id IN (...) - ~780 rows scanned/call).
   token_id leads (both queries filter it - a single value for #1, an IN-list for #2), then
   type/resolved as further equality narrowing. */
CREATE INDEX IF NOT EXISTS idx_incidents_token_type_resolved ON integrity_incidents(token_id, type, resolved);
/* Serves index.ts's per-tick "what incidents opened THIS tick" read (SELECT token_id, type,
   details FROM integrity_incidents WHERE opened_at = ?, alert composition step) - no token_id
   predicate, so the index above doesn't help - not in the original d1 insights
   top-4, same growing-full-scan shape, cheap to add given this table's low insert rate. */
CREATE INDEX IF NOT EXISTS idx_incidents_opened_at ON integrity_incidents(opened_at);
/* Serves reads of the newest incidents by type (status-daily.ts names it with INDEXED BY): SELECT ... FROM
   integrity_incidents WHERE type IN (...) ORDER BY id DESC LIMIT n. Neither index above can serve
   it (the first leads with token_id, the second is on opened_at), so without this one SQLite walks
   the rowid backwards and filters by type as it goes. In production ~99.98% of rows are
   'collector_error' noise (8,639 of 8,641 at the time of writing), so finding the newest 2
   integrity rows means reading past every one of them - a cost that only ever grows. With
   (type, id) the IN-list becomes one index range per type, so only rows of the requested types
   are read and operational noise is never touched. SQLite then sorts the matches by id with a
   temp B-tree (verified with EXPLAIN QUERY PLAN), so the cost is proportional to the number of
   rows OF THE REQUESTED TYPES, not to the page size - small for the integrity scope (a handful of
   rows), unbounded for scope 'all' / 'operational'. A single-type walk is ordered by id directly. */
CREATE INDEX IF NOT EXISTS idx_incidents_type_id ON integrity_incidents(type, id);
CREATE TABLE IF NOT EXISTS gaps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_block INTEGER NOT NULL,
  to_block INTEGER NOT NULL,
  reason TEXT NOT NULL,
  resolved INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS ticks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  anchor_block INTEGER,
  ok INTEGER NOT NULL,
  duration_ms INTEGER,
  subrequests INTEGER,
  rows_written INTEGER,
  note TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS alerts_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  severity TEXT NOT NULL,
  message TEXT NOT NULL,
  /* 0 = queued, 1 = sent to Telegram, 2 = expired unsent (older than 24h when a flush ran, so it
     was never sent, see alerts.ts's expireStaleAlerts), 3 = refused by Telegram for good (a 400 about
     the message itself, see sendOutboxRow), so it never blocks the queue. No CHECK: the column has always been a
     plain integer, and 2 and 3 need no DDL, so no migration accompanies them. */
  delivered INTEGER NOT NULL DEFAULT 0,
  alert_type TEXT,
  token_id INTEGER
);
/* Coalescing outbox: at most one alert
   per (alert_type, token_id) per rolling hour. Both columns are nullable (a heartbeat alert has
   neither a meaningful "type" beyond its own severity, nor a specific token — a chain-wide
   incident has a type but token_id IS NULL) and populated only by callers that pass a dedupe key
   (alerts.ts's queueAlert, index.ts's per-tick incident/review alert composition) - existing rows
   written before this migration, and any caller that doesn't pass one, simply have both NULL,
   which never matches a dedupe lookup (SQLite's NULL != NULL) and is therefore never
   incorrectly deduped against. Serves the dedupe read this coalescing needs (WHERE delivered = 0
   AND ts >= <1h-ago> [AND alert_type = ? AND token_id IS ?]) - `delivered` first (the
   overwhelmingly selective predicate: almost every historical row is already delivered=1, or sits
   forever undelivered pre-Telegram-activation, but the dedupe window only ever cares about the
   last hour), `ts` second to bound the scan to that window without a full table scan of every
   undelivered row ever queued. */
CREATE INDEX IF NOT EXISTS idx_alerts_outbox_delivered_ts ON alerts_outbox(delivered, ts);
/* Serves index.ts's own per-tick "how many alert rows
   did THIS tick write" count (SELECT COUNT(*) FROM alerts_outbox WHERE ts = ?, twice per call site
   - the rowsWritten accounting at the end of a normal tick, and the resolveAnchors-failure
   fallback path) - no `delivered` predicate, so idx_alerts_outbox_delivered_ts above (delivered-
   led) can't narrow via its leading column and this degraded to a full COVERING-index SCAN of
   every row ever queued (d1 insights: 572k reads/77 calls, ~7.4k rows/call). Confirmed via local
   EXPLAIN QUERY PLAN: "SCAN alerts_outbox USING COVERING INDEX idx_alerts_outbox_delivered_ts"
   before this index, "SEARCH ... USING COVERING INDEX idx_alerts_outbox_ts (ts=?)" after. Write
   cost: one more index entry per alert row (~600/day estimated) - trivial. */
CREATE INDEX IF NOT EXISTS idx_alerts_outbox_ts ON alerts_outbox(ts);
/* Makes registry growth discovery automatic instead of relying on a
   manual scan (how GLD/SHY were first found). GET /__ingest/next's response carries an
   additional, address-UNSCOPED query (topics [TRANSFER, ZERO32, <known emission topics>], no
   address filter — the whole point is matching contracts NOT YET in the registry) alongside its
   existing four registry-scoped ones - POST /__ingest groups whatever unknown-address mint logs
   land from it (by address) and UPSERTs one row per address here instead of silently dropping
   them the way writeChunk already does for any address outside tokenByAddr. `address` is the
   natural PK (one row per candidate) - `first_block`/`last_block` track the observed mint window
   so far - `mint_count` accumulates across POSTs. Zero RPC in the handler - this is pure D1
   writes over log data the relay already fetched and sent. Onboarding a real candidate
   (registry/scripts/onboard-tokens.ts) is a separate, human-reviewed step - this table only ever
   surfaces candidates, never auto-registers one. */
CREATE TABLE IF NOT EXISTS discovery_candidates (
  address TEXT PRIMARY KEY,
  first_block INTEGER NOT NULL,
  last_block INTEGER NOT NULL,
  mint_count INTEGER NOT NULL,
  first_seen_at TEXT NOT NULL
);
/* The public-facing three-axis status row — ONE row per
   registry token, refreshed batch-first by materialize.ts's phase 2 (the SAME materializeTick as
   events_buckets' phase 1, sharing its one final db.batch). The three axes: (1) STATE —
   `state_as_of_*`/`total_supply`/`treasury_balance`/`ui_multiplier`, always from the token's LATEST
   balance_snapshots row regardless of how old — NULL only when the token has NEVER had a snapshot
   at all ("dated numbers, never blank cells" — a stale-but-dated number is honest, a blank cell
   invites the reader to assume "zero" or "unknown" instead of "as of block N"). (2) LEDGER COVERAGE
   — `ledger_as_of_block` is the materializer's OWN per-token watermark into the ingest_dirty queue
   (never the raw chain cursor — a token can lag behind cursorBlock while its own dirty
   rows are still queued), and `ledger_coverage_24h`/`_7d` classify how current that watermark is
   against each rolling window (`'gap'` beats `'partial'` beats `'complete'` — an unresolved chain
   gap overlapping the window always wins regardless of how fresh ledger_as_of_block otherwise
   looks). (3) FLAGS — `flags` is a JSON array of the DISTINCT `integrity_incidents.type` values
   still open (`resolved=0`) for that token — types only, never incident IDs or details (those stay
   internal — the public surface says WHAT kind of question is open, not the investigation itself).
   `events_24h`/`events_7d` are event COUNTS (mint+burn+issue+redeem), summed in code from
   events_buckets, never amounts — this table makes no claim about magnitude, only activity level.
   `name` is deliberately NOT a column here — it comes from the registry bundle in the api worker
   — this table is refreshed by a Worker cron tick and has no reason to duplicate
   slow-changing registry metadata that never needs a materializer pass to change.
   Write volume: |refreshSet| per tick (~5-30 in steady state — dirty tokens plus whatever the
   24h/7d window boundary walks out of relevance) x ticks/day ~= a few thousand UPSERTs/day —
   trivial next to events_buckets' own write volume. */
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
  price_answer TEXT,
  price_decimals INTEGER,
  price_updated_at INTEGER,
  price_paused INTEGER,
  supply_7d_ago TEXT,
  supply_30d_ago TEXT,
  issues_24h INTEGER NOT NULL DEFAULT 0,
  redeems_24h INTEGER NOT NULL DEFAULT 0,
  net_supply_24h TEXT NOT NULL DEFAULT '0',
  issues_7d INTEGER NOT NULL DEFAULT 0,
  redeems_7d INTEGER NOT NULL DEFAULT 0,
  net_supply_7d TEXT NOT NULL DEFAULT '0',
  updated_at TEXT NOT NULL
);
/* The single-row site-wide index the api worker serves from directly
   (id=1 is the only row this table will ever hold — same CHECK-enforced singleton shape as
   `cursors`). `json` is the WHOLE rendered index — `{ as_of_time, as_of_block, last_event_block,
   tokens: [...] }` — built in code every materializer pass from the FULL current
   public_token_summary state (this pass's freshly-computed rows merged over the rows that already
   existed for every OTHER token), not a partial diff — the api worker's read path is then a single
   `SELECT json FROM public_site_snapshot WHERE id=1`, zero server-side joins or aggregation ever
   needed to answer the public index request. `as_of_block` is `cursorBlock` (the tick's own chain
   cursor, not a token's ledger_as_of_block — this row answers "as of what block was this INDEX
   assembled", a different question from any one token's own ledger currency). Write volume: one
   row per materializer pass that actually touched anything (~ticks/day that have real activity,
   roughly 3-8k/day at current tick cadence) — the whole point of a singleton is that this is a
   REPLACE, never a growing table. */
CREATE TABLE IF NOT EXISTS public_site_snapshot (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  json TEXT NOT NULL,
  as_of_time TEXT NOT NULL,
  as_of_block INTEGER NOT NULL
);
/* One row per UTC day, rewritten by every materializer pass that day, so the row left at the
   end of the day is that day's closing figure. Feeds the site-wide total-value chart without
   any read-time aggregation. */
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
/* Frozen weekly reports - the citable artefact. Insert-only: a correction is a NEW row whose
   supersedes names the week it corrects, the original stays readable. No code path updates
   or deletes a row here. */
CREATE TABLE IF NOT EXISTS public_weekly_reports (
  week TEXT PRIMARY KEY,
  json TEXT NOT NULL,
  closing_block INTEGER NOT NULL,
  ledger_complete INTEGER NOT NULL CHECK (ledger_complete IN (0,1)),
  frozen_at TEXT NOT NULL,
  supersedes TEXT
);
/* For a lookup of a report and every correction naming it (week = ? OR supersedes = ?). No query in this
   repository makes that lookup any more: dropping the index takes a migration. */
CREATE INDEX IF NOT EXISTS idx_weekly_reports_supersedes ON public_weekly_reports(supersedes);
/* One row per token that has a balance snapshot: the hourly full-history reconciliation written
   by history-proof.ts. snap_block and total_supply are the snapshot compared with: the token's
   newest balance_snapshots row at or below its ledger watermark. net is everything minted minus
   everything burned at or below snap_block, summed in code as exact integers, and diff is net
   minus total_supply. Both are NULL while status is 'ledger-behind' (no snapshot is at or below
   the watermark, so nothing was compared, and snap_block is then the newest snapshot). Upserted in
   place: only the latest check is kept. */
CREATE TABLE IF NOT EXISTS token_history_proof (
  token_id INTEGER PRIMARY KEY REFERENCES tokens(id),
  snap_block INTEGER NOT NULL,
  net TEXT,
  total_supply TEXT NOT NULL,
  diff TEXT,
  status TEXT NOT NULL CHECK (status IN ('match','mismatch','ledger-behind')),
  checked_at TEXT NOT NULL
);
/* The first block of each UTC day. Days before the collector started recording day boundaries
   are read once from the chain (scripts/gen-chain-days.ts, INSERT OR REPLACE). After that, each
   day uses the lowest snapshot block seen on that day's first hourly check by history-proof.ts
   (INSERT OR IGNORE, so a chain-read row is kept). */
CREATE TABLE IF NOT EXISTS chain_days (
  day TEXT PRIMARY KEY,
  block INTEGER NOT NULL
);
/* One row per token per UTC day: the ui multiplier and Chainlink price as first seen that day,
   written by history-proof.ts from public_token_summary (INSERT OR IGNORE, first reading wins).
   The daily series takes each day's multiplier and price from here. */
CREATE TABLE IF NOT EXISTS token_days (
  token_id INTEGER NOT NULL REFERENCES tokens(id),
  day TEXT NOT NULL,
  ui_multiplier TEXT,
  price_answer TEXT,
  price_decimals INTEGER,
  price_paused INTEGER,
  PRIMARY KEY (token_id, day)
);
/* One row per snapshotted token: its daily series since launch as JSON (token-series.ts), bounded
   at MAX_SERIES_POINTS points, rebuilt once per UTC day. The token page reads it in one statement. */
CREATE TABLE IF NOT EXISTS public_token_series (
  token_id INTEGER PRIMARY KEY REFERENCES tokens(id),
  json TEXT NOT NULL,
  built_day TEXT NOT NULL
);
/* Singleton: sparklines for every token and the daily total-value history, rebuilt with the
   token series. Written last, so built_day only advances once every token row is written. */
CREATE TABLE IF NOT EXISTS public_site_series (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  json TEXT NOT NULL,
  built_day TEXT NOT NULL
);
/* Human-in-the-loop labeling, schema only in v1 — the CLI and
   POST /__labels endpoint are deferred to the first real post-calibration anomaly
   and are NOT built here. `public_labels` holds one label per row, `state` walking
   'draft' -> 'published' -> 'retracted' (CHECK-enforced) — the public rule is that nothing is
   ever deleted, retraction is a state plus a reason (`retracted_at`/`retract_reason`), same
   discipline as integrity_incidents' own resolved-not-deleted convention above. `label_reviews`
   is the audit trail of every human decision on a label: `label_id` is the publish-to-label link,
   `reviewer` defaults to the single known actor so far ('operator'), and `decision` is
   CHECK-restricted to 'approve'/'reject'/'retract'/'resolve_incident'. `anomaly_id` and
   `incident_id` are both nullable — a review can originate from either surface, or neither — but
   `decision='resolve_incident'` is the review flow's only path to closing an r0a/r0b integrity
   incident (those never auto-resolve, per detect-r0.ts), and every decision row requires a
   non-empty `reason`, so a resolve_incident decision always carries its justification on the
   record. Writes per day are roughly zero until the first real post-calibration flow exists. */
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
/* `label_id` is NULLABLE, and the CHECK below is what keeps that from being a loophole. The
   original definition made it NOT NULL, which looked right while this table only recorded
   decisions ABOUT labels — but the same flow is the only path that closes an r0a/r0b divergence
   incident, and closing one involves no label at all. A NOT NULL column would have forced every
   closure to invent a label row that means nothing, padding the audit trail with fiction to
   satisfy a constraint.

   The rule the CHECK states is "exactly ONE subject per review": a review concerns a label, an
   anomaly, or an incident, and resolve_incident is exactly the incident case. The first attempt
   at this constraint still assumed approve/reject always meant a label, and so rejected the
   review tool's very first real write — a reading recorded against a detector anomaly, which has
   no label either. That rejection was the constraint working: the alternative was a reviews table
   where nobody could tell what a row was about. The table was empty in production both times, so
   it was recreated correct rather than migrated around. */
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
/* Daily comparison of the registry with Robinhood's official Stock Token list (the JSON behind
   docs.robinhood.com/chain/contracts/), see robinhood-list.ts. Singleton row (id = 1, like
   cursors). `last_check_day` (YYYY-MM-DD, UTC) gates the check to once per day, the one statement
   a tick spends on it otherwise. `consecutive_failures` counts failed days (fetch error, HTTP
   error, shape error) and `failure_alerted` records that the failure alert for the current run
   of failures went out. `open_findings` is a JSON array of the fingerprints of the findings
   alerted and still present at the last successful check: a finding alerts when it first
   appears, not again while it persists, and again if it disappears and comes back. */
CREATE TABLE IF NOT EXISTS robinhood_list_check (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_check_day TEXT NOT NULL,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  failure_alerted INTEGER NOT NULL DEFAULT 0,
  open_findings TEXT NOT NULL DEFAULT '[]',
  last_ok_at TEXT
);
/* One row per UTC day for the public /status page, written at the end of every tick
   (status-daily.ts): the ticks the collector ran that day, how many of them were ok (ticks.ok = 1)
   and how many could not finish (the tick failed before its last step, recorded with ok = 0 by
   recordTickFailure), and the integrity incidents (r0a_divergence, r0b_divergence, rebaseline)
   opened that day with how many of those are resolved by now. Collector read errors are not
   counted as incidents. The tick counters are incremented once per tick. The incident columns are
   recounted from integrity_incidents for the last 30 days on every tick, so a later resolution
   shows on the day the incident was opened. Days before the table existed are filled once from
   ticks and integrity_incidents by collector/migrations/2026-10-status-and-multipliers.sql, which
   is idempotent. */
CREATE TABLE IF NOT EXISTS public_status_daily (
  day TEXT PRIMARY KEY,
  ticks_total INTEGER NOT NULL DEFAULT 0,
  ticks_ok INTEGER NOT NULL DEFAULT 0,
  ticks_incomplete INTEGER NOT NULL DEFAULT 0,
  incidents_opened INTEGER NOT NULL DEFAULT 0,
  incidents_resolved INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
/* Robinhood's published multiplier for each registry token, stored by the daily token list check
   (robinhood-list.ts) on a successful day: `current_multiplier` and `pending_multiplier` as
   integers scaled by 1e18 (the unit of ui_multiplier), `pending_multiplier` NULL when none is
   pending, `checked_day` the UTC day of the check. A token no longer in the list loses its row at
   the next successful check. The token page compares it with the on-chain uiMultiplier. */
CREATE TABLE IF NOT EXISTS robinhood_token_multipliers (
  address TEXT PRIMARY KEY,
  current_multiplier TEXT NOT NULL,
  pending_multiplier TEXT,
  checked_day TEXT NOT NULL
);
/* Leases that keep two overlapping ticks out of the same section (detector-lock.ts). One row per
   lease name. `holder` identifies the tick holding it and `expires_at` (epoch milliseconds, wall
   clock) is when another tick may take it over, so a tick that dies without releasing blocks the
   section for at most the lease length. The 'detectors' lease covers index.ts step 6: a tick that
   finds it held skips its detector section and leaves the work queued. The collector runs without
   the table (it logs and runs the section unlocked), so the table can be created before or after
   the deploy, see collector/migrations/2026-10-detector-lock.sql. */
CREATE TABLE IF NOT EXISTS collector_leases (
  name TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
/* Small key/value state the collector keeps about itself. 'registry_hash' is the SHA-256 of the
   compiled registry as seedTokens last wrote it (index.ts ensureTokenIdByAddr): a cold isolate whose
   compiled registry hashes the same, with every registry token present in tokens, skips the
   ~196-statement re-seed. The collector runs without the table (it seeds on every cold isolate, as
   before), see collector/migrations/2026-10-registry-seed-hash.sql. */
CREATE TABLE IF NOT EXISTS collector_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
/* One row per token whose history before live ingest is loaded automatically (history-backfill.ts).
   The migration that creates the table marks every token then present `done` (their history was
   loaded by hand), so a row is added only for a token that joins the registry later. States:
   queued (chunks still to fetch, from next_block up to end_block), loaded (every chunk written,
   its buckets being rebuilt from bucket_next), verifying (buckets rebuilt, waiting for a history
   proof checked after that), done, manual (no known start block or a proof that disagrees: a person
   runs the manual backfill and closes the row). start_block is the
   token's first mint seen by discovery_candidates minus a margin. end_block is the block of the
   token's first balance_snapshots row (inclusive: live ingest may have passed that block before the
   token joined it, and R0 never pairs events at a token's first snapshot block). */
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

/* Daily use counts of the MCP server at /mcp (api/src/mcp/usage.ts): one row per day, method, tool,
   client name, user-agent product and outcome. No wallet, no input, no IP. */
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

/* Why a counted tool call ended in 'error', per day, tool and client name (api/src/mcp/usage.ts):
   invalid_input, not_found, unavailable (payment set-up or facilitator) or internal. Kept apart from
   mcp_usage so directory probes calling tools with empty arguments can be told from failures. No
   argument, wallet or IP. */
CREATE TABLE IF NOT EXISTS mcp_errors (
  day TEXT NOT NULL,
  tool TEXT NOT NULL,
  client TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('invalid_input','not_found','unavailable','internal')),
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, tool, client, reason)
);

/* The events of Robinhood's role registry that record a power being used (collector/src/control-events.ts):
   blocks, the global pause, code replacements, role grants and revokes. The record of use is built
   from them. */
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

/* Multiplier changes of the registry's tokens (UIMultiplierUpdated, UIMultiplierUpdateCancelled,
   MultiplierUpdated), read with the role registry in one HyperSync request (control-read.ts). Every
   change is kept whatever its size: the morning report decides which ones are leads, so the
   threshold can move without a deploy. Values are as emitted: multipliers scaled by 1e18,
   effective_at in unix seconds. */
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
