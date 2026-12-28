/** The tick's constants that tests read too, apart from index.ts: the Workers runtime takes every export of the
 * entry file for a handler, and `wrangler dev` does not start when one is a number or a string. */
import { PARTIAL_SLACK_BLOCKS } from './materialize.js';

/**
 * Detector-loop token budget. The `ingest_dirty` watermark always advances to the max id read this
 * tick; `dirty_deferred` (schema.sql) holds the tokens the detector loop has not examined yet, and
 * deferred tokens are picked first. 24 tokens per tick is a D1 statement budget: measured against the
 * 192-token `REGISTRY` in steady state, cost ≈ 216 + 5.8·N statements (N=5 -> 244, N=10 -> 274,
 * N=30 -> 389; the ~216 floor is gone, see `tokens.last_snapshot_ts` in schema.sql). Wall time was
 * 1.1-5.4 s, so only statement count binds. The ceiling is ~1,000 D1 binding calls per invocation.
 */
export const DIRTY_TOKENS_PER_TICK = 24;

/**
 * Bounds how many new `ingest_dirty` rows a tick reads (`ORDER BY id ASC LIMIT`). The bounded read
 * is what makes advancing the watermark to the max id read safe: a huge backlog just takes more
 * ticks to drain. 48 covers the busy-profile arrival rate (~37 rows/tick at 4.4 ticks/h) with margin;
 * the read is one indexed `id > ? ORDER BY id LIMIT ?`, so there is no statement-cost reason to
 * lower it.
 */
export const DIRTY_ROWS_PER_TICK = 48;

/**
 * Budget check immediately before step 6b (`materializeTick`). Skipping materialization for a tick
 * is safe: its watermark does not advance when it does not run, so the next tick picks up the same
 * `ingest_dirty` range (the same property the `try`/`catch` around that call relies on).
 *
 * Sized to trip only on a pathological tick. The worst modeled tick (rebaseline-triggered
 * full-registry refresh, both dirty caps saturated, the detector loop's 700 guard tripped) reaches
 * ~762 statements by this point; steady state is ~333; the largest tick ever measured is 811 (a
 * one-time bootstrap pass). 2_000 leaves over 2.5x margin. It is not a binding-call safety measure
 * (batching protects that ceiling); it exists so a skip is legible and rare.
 */
export const PRE_MATERIALIZE_MAX_D1_STATEMENTS = 2_000;

/**
 * How far the cursor may trail the anchor while the cron tick leaves ingestion to the dispatched
 * relay. A relay that is dispatched but never delivers (workflow failing, runner outage) would
 * otherwise leave nothing ingesting. Beyond this lag the tick tries its own ingest again, as it does
 * without a relay. Same width as `PARTIAL_SLACK_BLOCKS`: the point where published ledger coverage
 * degrades anyway; a healthy relay keeps the cursor within a few thousand blocks of the anchor.
 */
export const RELAY_DELEGATED_MAX_LAG_BLOCKS = PARTIAL_SLACK_BLOCKS;

/** `collector_meta` key of the hash of the registry `seedTokens` last wrote (schema.sql). */
export const REGISTRY_HASH_KEY = 'registry_hash';
