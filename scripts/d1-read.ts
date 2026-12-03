/**
 * Read-only D1 queries for maintenance scripts, through Cloudflare's query API with a read-only token
 * given as CF_D1_READ_TOKEN (never printed or logged). The account and the production database are read
 * from api/wrangler.jsonc, the one place they are configured (the source export redacts them there).
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// A path built from import.meta.url (a string), not a URL object: under a Worker package's tsconfig
// (multiplier/scripts imports this file) the global URL is the workerd one, which node:fs does not accept.
const WRANGLER = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../api/wrangler.jsonc'), 'utf8');

function fromWrangler(re: RegExp, what: string): string {
  const m = re.exec(WRANGLER);
  if (!m) throw new Error(`api/wrangler.jsonc names no ${what}`);
  return m[1]!;
}

const ACCOUNT = fromWrangler(/"account_id":\s*"([^"]+)"/, 'account_id');
/** The production database of the collector and the api: the api's DB binding. */
export const PEGPROOF_DB = fromWrangler(/"binding":\s*"DB",[^}]*?"database_id":\s*"([^"]+)"/, 'DB database_id');

export async function d1Query<T>(databaseId: string, sql: string, params: unknown[] = []): Promise<T[]> {
  const token = process.env.CF_D1_READ_TOKEN;
  if (!token) throw new Error('CF_D1_READ_TOKEN is not set');
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/d1/database/${databaseId}/query`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ sql, params }),
  });
  const json = (await res.json()) as { success: boolean; errors?: unknown; result?: { results: T[] }[] };
  if (!json.success) throw new Error(`D1 query failed: ${JSON.stringify(json.errors)}`);
  return json.result?.[0]?.results ?? [];
}
