import { describe, it, expect } from 'vitest';
import {
  parseArgs,
  validate,
  buildIncidentClose,
  buildAnomalyVerdict,
} from '../collector/scripts/review-findings.js';

/**
 * The operator review tool's rules, tested where they live — in pure functions, so the guarantees
 * hold without a database. What matters here is not that the SQL runs but that the tool REFUSES
 * the shapes that would quietly damage the audit trail.
 */
describe('review-findings — argument rules', () => {
  it('rejects a verdict with no reason, and a token gesture of one', () => {
    expect(validate(parseArgs(['--incident', '5']))).toMatch(/reason/);
    expect(validate(parseArgs(['--incident', '5', '--reason', 'ok']))).toMatch(/at least 10/);
    expect(validate(parseArgs(['--incident', '5', '--reason', '          ']))).toMatch(/at least 10/);
  });

  it('accepts a real reason', () => {
    expect(validate(parseArgs(['--incident', '5', '--reason', 'reconciled by hand against the chain']))).toBeNull();
  });

  it('refuses to act on two findings at once', () => {
    const a = parseArgs(['--incident', '5', '--anomaly', '7', '--reason', 'whatever it may be']);
    expect(validate(a)).toMatch(/not both/);
  });

  it('an anomaly needs an explicit verdict; an incident must not carry one', () => {
    expect(validate(parseArgs(['--anomaly', '7', '--reason', 'looked at the chain']))).toMatch(/--verdict/);
    expect(
      validate(parseArgs(['--incident', '5', '--verdict', 'explained', '--reason', 'looked at the chain']))
    ).toMatch(/applies to an anomaly/);
  });

  it('rejects an unknown verdict and a non-numeric id rather than guessing', () => {
    expect(() => parseArgs(['--anomaly', '7', '--verdict', 'maybe'])).toThrow(/explained\|confirmed/);
    expect(() => parseArgs(['--incident', 'abc'])).toThrow(/positive integer/);
    expect(() => parseArgs(['--incident', '-3'])).toThrow(/positive integer/);
  });

  it('does nothing at all when asked for nothing', () => {
    expect(validate(parseArgs([]))).toMatch(/nothing to do/);
    expect(validate(parseArgs(['--list']))).toBeNull();
  });
});

describe('review-findings — the statements it writes', () => {
  const NOW = '2026-10-05T07:00:00.000Z';

  it('an incident closure records the reason and the resolution together', () => {
    const [review, update] = buildIncidentClose(42, 'reconciled by hand', 'operator', NOW);
    expect(review).toContain("'resolve_incident'");
    expect(review).toContain('incident_id');
    expect(review).toContain("'reconciled by hand'");
    // The guard matters: re-closing an already-closed incident must change nothing.
    expect(update).toContain('resolved = 1');
    expect(update).toContain('resolved = 0');
  });

  it('an anomaly verdict keeps the detector\'s own record intact and only adds a reading', () => {
    const [review, update] = buildAnomalyVerdict(9222, 'explained', 'large but legitimate issuance', 'operator', NOW);
    expect(review).toContain('anomaly_id');
    expect(review).toContain('label_id, '); // explicitly NULL, never an invented label
    expect(update).toMatch(/UPDATE anomalies SET state = 'explained' WHERE id = 9222/);
    expect(update).not.toMatch(/DELETE/i);
  });

  it('quotes are escaped, so a reason can be written the way a person would write it', () => {
    const [review] = buildIncidentClose(1, "operator's own reconciliation", 'operator', NOW);
    expect(review).toContain("'operator''s own reconciliation'");
  });
});
