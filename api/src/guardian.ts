/** Per-isolate rolling cap on D1 rows read. D1 reads are metered per account and shared with the
 * collector (the cap was sized for the Free plan's 5M reads/day; the account is on Workers Paid now),
 * so over the cap the API refuses rather than let one hot client run up reads. Per-isolate only:
 * Workers has no cross-isolate counter, so this bounds one hot isolate, not a global rate. */
export const GUARDIAN_ROWS_PER_MINUTE = 50_000;
const WINDOW_MS = 60_000;
let windowStart = 0;
let rowsInWindow = 0;

export function recordRowsRead(n: number, now: number = Date.now()): void {
  if (now - windowStart >= WINDOW_MS) { windowStart = now; rowsInWindow = 0; }
  rowsInWindow += n;
}
export function overBudget(now: number = Date.now()): boolean {
  if (now - windowStart >= WINDOW_MS) return false;
  return rowsInWindow >= GUARDIAN_ROWS_PER_MINUTE;
}
/** Test-only: the module-level counters are per-isolate by design and tests share an isolate. */
export function __resetGuardianForTest(): void { windowStart = 0; rowsInWindow = 0; }
