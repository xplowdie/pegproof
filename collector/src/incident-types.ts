/**
 * Every `integrity_incidents.type` value the collector can write. These strings are persisted
 * verbatim in D1 and read back by the paid `/api/v1/incidents` feed, so a value here must never
 * be renamed without a data migration. test/incident-types.test.ts derives the set of types
 * actually inserted from this directory's source and fails if it differs from the two sets below,
 * so a new type cannot be added at an insert site without being categorised.
 */

/** A treasury-balance delta disagrees with the ledger delta over a block window. */
export const R0A_DIVERGENCE = 'r0a_divergence';
/** A total-supply delta disagrees with the mint/burn ledger delta over a block window. */
export const R0B_DIVERGENCE = 'r0b_divergence';
/** Ledger continuity was broken (a declared gap) and a new baseline had to be established. */
export const REBASELINE = 'rebaseline';
/** A collector-side failure (RPC error, reorg settling, ...) — operational, not a finding. */
export const COLLECTOR_ERROR = 'collector_error';

/**
 * Incidents about the data itself, which a consumer of the ledger needs to know about. A rebaseline
 * belongs here, not in OPERATIONAL: ledger continuity was broken, which changes how every later
 * figure must be read, even though no divergence was detected.
 */
export const INTEGRITY: readonly string[] = [R0A_DIVERGENCE, R0B_DIVERGENCE, REBASELINE];

/** The divergences the public pages count as open integrity incidents. A rebaseline is an
 * integrity incident for the paid feed but is not counted as a divergence. */
export const R0_DIVERGENCES: ReadonlySet<string> = new Set([R0A_DIVERGENCE, R0B_DIVERGENCE]);

/** Incidents about the collector's own health; noise for a data consumer. */
export const OPERATIONAL: readonly string[] = [COLLECTOR_ERROR];
