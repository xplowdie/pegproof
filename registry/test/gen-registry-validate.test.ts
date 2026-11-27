import { describe, it, expect } from 'vitest';
import { validateRegistry, KNOWN_TREASURY_ADDRESSES, KNOWN_REDEMPTION_ADDRESSES, type RegistryEntry } from '../../collector/scripts/gen-registry.js';

/**
 * Structural guard — replaces the old assertion, which was effectively dead: `gen-registry.ts` used to only structurally validate 3 entries
 * (ADBE/AVGO/QCOM, by hardcoded ticker name); everything the attribution scripts have since
 * attributed to the other ~167+ tokens landed in registry.gen.ts with zero validation. These
 * tests exercise `validateRegistry` directly (pure, no fs/process access) rather than only via
 * `npm run gen`'s side effects.
 */

const TOKEN_ADDR = '0x1111111111111111111111111111111111111111';
const KNOWN_TREASURY = [...KNOWN_TREASURY_ADDRESSES][0];
const KNOWN_REDEMPTION = [...KNOWN_REDEMPTION_ADDRESSES][0];
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const UNVETTED_ADDR = '0x9999999999999999999999999999999999999999';

function baseEntry(overrides: Partial<RegistryEntry> = {}): RegistryEntry {
  return {
    address: TOKEN_ADDR,
    ticker: 'TEST',
    decimals: 18,
    emission: 'unknown',
    treasuries: [],
    redemptions: [],
    ...overrides,
  };
}

/** A minimal 192-entry registry (191 filler unknowns + the one entry under test) — validateRegistry
 * requires AT LEAST 192 total (the registry can grow, never shrink below the known-catalog
 * floor), so every test builds a full-length array rather than a 1-entry one. */
function registryOf(entry: RegistryEntry): RegistryEntry[] {
  const filler: RegistryEntry[] = [];
  for (let i = 0; i < 191; i++) {
    filler.push(baseEntry({ address: `0x${(i + 1).toString(16).padStart(40, '0')}`, ticker: `FILL${i}` }));
  }
  return [entry, ...filler];
}

describe('validateRegistry — structural guard', () => {
  it('accepts a well-formed treasury-emission entry (known, non-zero, non-self address)', () => {
    const entry = baseEntry({ emission: 'treasury', treasuries: [KNOWN_TREASURY] });
    expect(() => validateRegistry(registryOf(entry))).not.toThrow();
  });

  it('accepts a well-formed redemption-only entry (emission unknown, redemption known)', () => {
    const entry = baseEntry({ emission: 'unknown', redemptions: [KNOWN_REDEMPTION] });
    expect(() => validateRegistry(registryOf(entry))).not.toThrow();
  });

  it('accepts an entry with neither treasuries nor redemptions (emission unknown, nothing attributed yet)', () => {
    expect(() => validateRegistry(registryOf(baseEntry()))).not.toThrow();
  });

  it('rejects emission=treasury with an empty treasuries array', () => {
    const entry = baseEntry({ emission: 'treasury', treasuries: [] });
    expect(() => validateRegistry(registryOf(entry))).toThrow(/emission='treasury' but treasuries is empty/);
  });

  it('rejects a treasury address that is the zero address', () => {
    const entry = baseEntry({ emission: 'treasury', treasuries: [ZERO_ADDR] });
    expect(() => validateRegistry(registryOf(entry))).toThrow(/zero address/);
  });

  it('rejects a treasury address equal to the token\'s own address', () => {
    const entry = baseEntry({ emission: 'treasury', treasuries: [TOKEN_ADDR] });
    expect(() => validateRegistry(registryOf(entry))).toThrow(/equals the token's own address/);
  });

  it('rejects a treasury address outside the known set', () => {
    const entry = baseEntry({ emission: 'treasury', treasuries: [UNVETTED_ADDR] });
    expect(() => validateRegistry(registryOf(entry))).toThrow(/not in the known treasury set/);
  });

  it('rejects a redemption address that is the zero address', () => {
    const entry = baseEntry({ redemptions: [ZERO_ADDR] });
    expect(() => validateRegistry(registryOf(entry))).toThrow(/zero address/);
  });

  it("rejects a redemption address equal to the token's own address", () => {
    const entry = baseEntry({ redemptions: [TOKEN_ADDR] });
    expect(() => validateRegistry(registryOf(entry))).toThrow(/equals the token's own address/);
  });

  it('rejects a redemption address outside the known set', () => {
    const entry = baseEntry({ redemptions: [UNVETTED_ADDR] });
    expect(() => validateRegistry(registryOf(entry))).toThrow(/not in the known redemption set/);
  });

  it('rejects a registry shorter than the known-catalog floor (192)', () => {
    expect(() => validateRegistry([baseEntry()])).toThrow(/Expected at least 192 entries/);
  });

  it('accepts a registry LONGER than 192 — the registry can grow (onboarding/discovery)', () => {
    const extra = baseEntry({ address: '0xc9a981fee1f9dec688bb123ccdecc63d0debfc4e', ticker: 'GLD' });
    expect(() => validateRegistry([...registryOf(baseEntry()), extra])).not.toThrow();
  });

  it('rejects a registry with a duplicate address (even with 192+ entries)', () => {
    const dup = baseEntry({ ticker: 'DUPLICATE' }); // same address as the entry-under-test in registryOf
    expect(() => validateRegistry([...registryOf(baseEntry()), dup])).toThrow(/duplicate address/);
  });

  it('structurally validates EVERY entry, not just 3 hardcoded tickers (the bug this replaces)', () => {
    // A non-ADBE/AVGO/QCOM ticker with a bad treasury address must fail too — the whole point of
    // the fix (the old assertion only ever checked 3 specific ticker names).
    const filler: RegistryEntry[] = [];
    for (let i = 0; i < 191; i++) {
      filler.push(baseEntry({ address: `0x${(i + 1).toString(16).padStart(40, '0')}`, ticker: `FILL${i}` }));
    }
    filler[50] = baseEntry({
      address: `0x${(51).toString(16).padStart(40, '0')}`,
      ticker: 'SOMEOTHERTICKER',
      emission: 'treasury',
      treasuries: [UNVETTED_ADDR],
    });
    const entry = baseEntry();
    expect(() => validateRegistry([entry, ...filler])).toThrow(/SOMEOTHERTICKER.*not in the known treasury set/);
  });
});
