import { describe, it, expect } from 'vitest';
// @ts-ignore - plain .mjs script, no type declarations (same convention as attribute-emission.test.ts's import)
import { migrateEntry } from '../../collector/scripts/migrate-redemption-split.mjs';

/**
 * migrateEntry is the pure, per-entry transform the one-off migration script
 * applies to every registry/sources/treasuries.json entry: move the confirmed burner/redemption
 * address (0xa8553db0...) out of treasury_addresses into a new, disjoint redemption_addresses
 * field. These tests exercise the pure function directly (no file I/O), mirroring
 * attribute-emission.test.ts's own pattern for testing this script's exported pure pieces.
 */

const BURNER = '0xa8553db0049fc6843c0d00d0efc08d31848e3c74';
const EMISSION = '0xcfaece2151502da2a21d47234ae1f08618a60a94';

describe('migrateEntry', () => {
  it('moves the burner address out of treasury_addresses into redemption_addresses, keeping the emission address', () => {
    const { entry, changed, movedBurner } = migrateEntry({
      treasury_addresses: [EMISSION, BURNER],
      emission_mechanism: 'treasury',
      evidence: 'evidence text',
    });
    expect(entry.treasury_addresses).toEqual([EMISSION]);
    expect(entry.redemption_addresses).toEqual([BURNER]);
    expect(changed).toBe(true);
    expect(movedBurner).toBe(true);
    // evidence and emission_mechanism are untouched — this migration only reshapes addresses.
    expect(entry.evidence).toBe('evidence text');
    expect(entry.emission_mechanism).toBe('treasury');
  });

  it('an entry without the burner address is left with treasury_addresses unchanged, redemption_addresses normalized to []', () => {
    const { entry, changed, movedBurner } = migrateEntry({
      treasury_addresses: [EMISSION],
      emission_mechanism: 'treasury',
      evidence: 'evidence text',
    });
    expect(entry.treasury_addresses).toEqual([EMISSION]);
    expect(entry.redemption_addresses).toEqual([]);
    expect(changed).toBe(true); // shape normalized (redemption_addresses key added), even though nothing moved
    expect(movedBurner).toBe(false);
  });

  it('is idempotent: re-running on an already-migrated entry is a no-op (changed=false)', () => {
    const alreadyMigrated = { treasury_addresses: [EMISSION], redemption_addresses: [BURNER], emission_mechanism: 'treasury', evidence: 'x' };
    const { entry, changed, movedBurner } = migrateEntry(alreadyMigrated);
    expect(entry.treasury_addresses).toEqual([EMISSION]);
    expect(entry.redemption_addresses).toEqual([BURNER]);
    expect(changed).toBe(false);
    expect(movedBurner).toBe(false);
  });

  it('an entry with only the burner address (no emission) still moves it, leaving treasury_addresses empty', () => {
    const { entry, movedBurner } = migrateEntry({ treasury_addresses: [BURNER], emission_mechanism: 'unknown', evidence: 'x' });
    expect(entry.treasury_addresses).toEqual([]);
    expect(entry.redemption_addresses).toEqual([BURNER]);
    expect(movedBurner).toBe(true);
  });

  it('never mutates the input object', () => {
    const input = { treasury_addresses: [EMISSION, BURNER], emission_mechanism: 'treasury', evidence: 'x' };
    const snapshot = JSON.parse(JSON.stringify(input));
    migrateEntry(input);
    expect(input).toEqual(snapshot);
  });
});
