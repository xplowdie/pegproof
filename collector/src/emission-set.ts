/**
 * The emission set of a token: its own treasuries plus the platform's. A pure module (no D1), so the
 * detectors and the Minters history pass (scripts/minters-history.ts) use the same rule.
 */
import { PLATFORM_TREASURY_ADDRESSES } from './registry.gen.js';

export const PLATFORM_TREASURY_SET: ReadonlySet<string> = new Set(PLATFORM_TREASURY_ADDRESSES.map((a) => a.toLowerCase()));

/**
 * Whether a token's mints can be checked. A 'treasury' token is checked against its own treasuries
 * and the platform's; an 'unknown' one against the platform's alone, the rule ingest's classify()
 * already applies (no attribution of its own is missing evidence, not a different emission path).
 * A 'direct-mint' token mints straight to holders, so nothing can be checked.
 */
export function mintsCheckable(emission: string): boolean {
  return emission === 'treasury' || emission === 'unknown';
}

/**
 * Whether a mint to `to` went outside the token's emission set, or null when the token's mints
 * cannot be checked (see mintsCheckable).
 */
export function mintOutsideEmission(to: string, meta: { emission: string; treasuries: readonly string[] }): boolean | null {
  if (!mintsCheckable(meta.emission)) return null;
  const t = to.toLowerCase();
  return !PLATFORM_TREASURY_SET.has(t) && !meta.treasuries.some((a) => a.toLowerCase() === t);
}
