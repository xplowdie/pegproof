/**
 * Completeness of the event reader against the collector's hourly snapshots: wherever two consecutive
 * snapshots of a token show different multipliers, a change read from the events must take effect
 * between them, to the value the later snapshot shows. The other direction is not checked: a change
 * undone within the hour never shows in the snapshots.
 */
import type { EffectiveChange } from '../../registry/src/multiplier-verdict.js';

/** A snapshot's time is when the collector read, at a finalized block that can be up to about an
 * hour older (CCL on 11-06: read at 01:20 at a block of about 01:07). The value check below is what
 * ties a change to a step; the time window only keeps it near. */
export const CROSS_CHECK_SLACK_S = 3600;

/** Two consecutive snapshots of one token whose multipliers differ. Times are Unix seconds. */
export interface SnapshotStep {
  token: string;
  from_time: number;
  to_time: number;
  from: string;
  to: string;
}

export function crossCheck(changes: readonly EffectiveChange[], steps: readonly SnapshotStep[]): { steps: number; changes: number; unexplained: SnapshotStep[] } {
  const byToken = new Map<string, EffectiveChange[]>();
  for (const c of changes) {
    const k = c.token.toLowerCase();
    if (!byToken.has(k)) byToken.set(k, []);
    byToken.get(k)!.push(c);
  }
  const unexplained = steps.filter((s) => {
    const mine = byToken.get(s.token.toLowerCase()) ?? [];
    return !mine.some((c) => c.to === s.to && c.effective_at > s.from_time - CROSS_CHECK_SLACK_S && c.effective_at <= s.to_time);
  });
  return { steps: steps.length, changes: changes.length, unexplained };
}
