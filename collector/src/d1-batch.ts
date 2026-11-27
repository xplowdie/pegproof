/**
 * D1 allows 100 bound parameters per statement in total (`IN (<101 placeholders>)` fails with "too
 * many SQL variables"; 100 succeeds). A statement that binds other parameters beside an IN-list
 * chunks at `D1_IN_CLAUSE_BATCH - <extra count>`, or a chunk landing exactly on the cap throws. A
 * module of its own so materialize.ts and the detectors share it without importing index.ts.
 */
export const D1_IN_CLAUSE_BATCH = 100;

/** Splits `items` into chunks of at most `size`. */
export function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
