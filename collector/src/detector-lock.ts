/**
 * Tick overlap lock for the detector section (index.ts step 6).
 *
 * The cron tick and the relay-triggered tick (`/__tick`, ~20 s later) can overlap. Both then select
 * the same R0-pending tokens (the cron tick clears `r0_pending_block` only after its loop), run R0
 * on them twice and race `alreadyOpen()`'s incident dedup; both also read the same `ingest_dirty`
 * watermark. A lease row in `collector_leases` makes the second tick skip its detector section: its
 * pending and dirty work stays queued for the next tick.
 *
 * - Acquire is one conditional UPSERT: it inserts the row, or takes over a row whose lease has
 *   expired, and `RETURNING` says whether this call got it. Two ticks cannot both win.
 * - The lease expires after `DETECTOR_LOCK_TTL_MS`, so a tick that dies without releasing (isolate
 *   killed, D1 gone mid-tick) blocks detectors for at most that long. The detector section is
 *   bounded by the 45 s loop guard, so 5 minutes is never reached by a live holder.
 * - Release deletes the row only if this tick still holds it, so a late release by a tick whose
 *   lease already expired and was taken over cannot free the new holder's lease.
 * - Fail open: if the table does not exist yet (code deployed before the migration) or the acquire
 *   fails for any other reason, the outcome is `unavailable` and the tick runs its detectors
 *   exactly as it did before the lock existed.
 *
 * Times are wall-clock milliseconds (`Date.now()`), not the tick's `nowIso`: the cron tick's
 * `nowIso` is its scheduled time, which says nothing about when it is actually running.
 */

export const DETECTOR_LOCK_NAME = 'detectors';
export const DETECTOR_LOCK_TTL_MS = 5 * 60 * 1000;

export type DetectorLockOutcome = { kind: 'acquired' } | { kind: 'held' } | { kind: 'unavailable'; reason: string };

export async function acquireDetectorLock(
  db: D1Database,
  holder: string,
  nowMs: number,
  ttlMs: number = DETECTOR_LOCK_TTL_MS
): Promise<DetectorLockOutcome> {
  try {
    const row = await db
      .prepare(
        `INSERT INTO collector_leases (name, holder, expires_at) VALUES (?, ?, ?)
           ON CONFLICT(name) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at
           WHERE collector_leases.expires_at <= ?
         RETURNING holder`
      )
      .bind(DETECTOR_LOCK_NAME, holder, nowMs + ttlMs, nowMs)
      .first<{ holder: string }>();
    return row !== null && row.holder === holder ? { kind: 'acquired' } : { kind: 'held' };
  } catch (e) {
    return { kind: 'unavailable', reason: e instanceof Error ? e.message : String(e) };
  }
}

/** Never throws: a failed release leaves the lease to expire. */
export async function releaseDetectorLock(db: D1Database, holder: string): Promise<void> {
  try {
    await db.prepare('DELETE FROM collector_leases WHERE name = ? AND holder = ?').bind(DETECTOR_LOCK_NAME, holder).run();
  } catch (e) {
    console.warn('releaseDetectorLock failed (the lease will expire):', e instanceof Error ? e.message : String(e));
  }
}
