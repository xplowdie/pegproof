import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as T from '../collector/src/incident-types.js';

// The paid /api/v1/incidents feed filters with an explicit allowlist (api/src/reads.ts), so a type
// the collector can write but nobody categorised would silently vanish from the feed with no error.
// This derives the set of types the collector can actually INSERT from its own source, and fails
// if it differs from INTEGRITY ∪ OPERATIONAL.

const DIRS = ['collector/src', 'collector/scripts'];
const INSERT_RE = /INSERT\s+(?:OR\s+\w+\s+)?INTO\s+integrity_incidents\s*\(([^)]*)\)\s*VALUES\s*\(([^)]*)\)/g;

const constByName = new Map(
  Object.entries(T).filter(([, v]) => typeof v === 'string').map(([k, v]) => [k, v as string])
);

function insertedTypes(): { type: string; file: string }[] {
  const out: { type: string; file: string }[] = [];
  for (const dir of DIRS) {
    for (const f of readdirSync(dir).filter((n) => n.endsWith('.ts'))) {
      const src = readFileSync(join(dir, f), 'utf8');
      for (const m of src.matchAll(INSERT_RE)) {
        const cols = m[1].split(',').map((c) => c.trim());
        const vals = m[2].split(',').map((v) => v.trim());
        const at = cols.indexOf('type');
        if (at < 0) throw new Error(`${dir}/${f}: INSERT INTO integrity_incidents without a type column`);
        const v = vals[at];
        const interp = /^'\$\{(\w+)\}'$/.exec(v);
        const lit = /^'([^']*)'$/.exec(v);
        if (interp) {
          const resolved = constByName.get(interp[1]);
          if (resolved === undefined) throw new Error(`${dir}/${f}: unknown constant ${interp[1]} used as incident type`);
          out.push({ type: resolved, file: `${dir}/${f}` });
        } else if (lit) {
          out.push({ type: lit[1], file: `${dir}/${f}` });
        } else {
          throw new Error(`${dir}/${f}: incident type value ${v} is neither a literal nor an incident-types constant, so it cannot be categorised`);
        }
      }
    }
  }
  return out;
}

describe('incident type categorisation', () => {
  const inserted = insertedTypes();
  const actual = [...new Set(inserted.map((i) => i.type))].sort();
  const declared = [...T.INTEGRITY, ...T.OPERATIONAL].sort();

  it('finds the known insert sites (guards the scanner itself)', () => {
    expect(inserted.length).toBeGreaterThanOrEqual(5);
    expect(actual).toContain('rebaseline');
  });

  it('INTEGRITY ∪ OPERATIONAL equals every type the collector can insert', () => {
    const uncategorised = actual.filter((t) => !declared.includes(t));
    const unused = declared.filter((t) => !actual.includes(t));
    expect(
      uncategorised,
      `collector inserts incident type(s) ${JSON.stringify(uncategorised)} (${inserted
        .filter((i) => uncategorised.includes(i.type))
        .map((i) => i.file)
        .join(', ')}) that are in neither INTEGRITY nor OPERATIONAL in collector/src/incident-types.ts. ` +
        `Until categorised they are INVISIBLE in /api/v1/incidents (integrity-scope allowlist). Add them to the right set.`
    ).toEqual([]);
    expect(unused, `incident-types.ts declares ${JSON.stringify(unused)} but no insert site writes it - stale entry`).toEqual([]);
  });

  it('INTEGRITY and OPERATIONAL are disjoint', () => {
    expect(T.INTEGRITY.filter((t) => T.OPERATIONAL.includes(t))).toEqual([]);
  });

  it('constant values are the exact strings persisted in production', () => {
    expect([T.R0A_DIVERGENCE, T.R0B_DIVERGENCE, T.REBASELINE, T.COLLECTOR_ERROR]).toEqual([
      'r0a_divergence', 'r0b_divergence', 'rebaseline', 'collector_error',
    ]);
  });
});
