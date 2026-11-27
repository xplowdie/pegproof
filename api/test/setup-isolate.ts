import { env } from 'cloudflare:test';
import { beforeEach } from 'vitest';

// Vitest 3's pool isolated storage per test: every test started from the tables as its file's
// beforeAll left them, with no rows another test wrote and AUTOINCREMENT counters back at their
// start. The Vitest 4 pool isolates per file only, so this restores that per test: before each
// test (and before the test file's own beforeEach, which run after setup-file hooks) every row of
// every table is deleted and the counters reset. Tables are kept, so a schema applied in beforeAll
// survives. Foreign keys are deferred to the end of the batch, so the deletion order is free.
beforeEach(async () => {
  const db = (env as { DB?: D1Database }).DB;
  if (!db) return;
  const tables =
    (
      await db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'd1_%'")
        .all<{ name: string }>()
    ).results ?? [];
  const hasSequence = await db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'").first();
  if (tables.length === 0 && !hasSequence) return;
  await db.batch([
    db.prepare('PRAGMA defer_foreign_keys = on'),
    ...tables.map((t) => db.prepare(`DELETE FROM "${t.name.replace(/"/g, '""')}"`)),
    ...(hasSequence ? [db.prepare('DELETE FROM sqlite_sequence')] : []),
  ]);
});

// The Vitest 3 pool also isolated the Cache API per test; the site caches its 200s in
// caches.default (src/index.ts), so a page cached by one test would answer the next one. The Cache
// API cannot list its keys, so every put is recorded and those keys are deleted before each test.
const cachedKeys = new Set<string>();
const cacheProto = Object.getPrototypeOf(caches.default) as Cache;
const put = cacheProto.put;
cacheProto.put = function (this: Cache, request: RequestInfo | URL, response: Response) {
  cachedKeys.add(typeof request === 'string' ? request : request instanceof URL ? request.href : request.url);
  return put.call(this, request, response);
};
beforeEach(async () => {
  for (const key of cachedKeys) await caches.default.delete(key);
  cachedKeys.clear();
});
