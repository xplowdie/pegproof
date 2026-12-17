// @ts-ignore - vitest pool-workers handles ?raw imports
import collector from '../../../collector/schema.sql?raw';
// @ts-ignore
import b20 from '../../../b20/schema.sql?raw';
// @ts-ignore
import solana from '../../../solana/schema.sql?raw';

const SCHEMAS = { collector, b20, solana } as Record<string, string>;

/** A worker's real schema on its test database, so a column the home page reads cannot drift from the table. */
export async function applySchema(db: D1Database, worker: 'collector' | 'b20' | 'solana' = 'collector') {
  for (const stmt of SCHEMAS[worker]!.split(';').map((s: string) => s.replace(/\s+/g, ' ').trim()).filter(Boolean)) {
    await db.prepare(stmt).run();
  }
}
