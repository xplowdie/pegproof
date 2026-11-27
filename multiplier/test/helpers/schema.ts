// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../../schema.sql?raw';

/** schema.sql statement by statement, as the remote migration runs it (block comments, no `;` inside one). */
export async function applySchema(d1: D1Database): Promise<void> {
  for (const stmt of (schema as string).split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean)) {
    await d1.prepare(stmt).run();
  }
}
