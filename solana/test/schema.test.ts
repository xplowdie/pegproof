import { env } from 'cloudflare:test';
import { applySchema } from './helpers/schema.js';

const db = (env as { DB: D1Database }).DB;

it('schema applies twice without error and creates the seven tables', async () => {
  await applySchema(db);
  await applySchema(db);
  const rows = (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'sol_%' ORDER BY name").all<{ name: string }>()).results;
  expect(rows.map((r) => r.name)).toEqual(['sol_changes', 'sol_keys', 'sol_meta', 'sol_state', 'sol_summary', 'sol_supply', 'sol_uses']);
});
