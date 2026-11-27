// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../../../collector/schema.sql?raw';

/** Counts D1 statements and summed meta.rows_read for everything a request does.
 * Every public route asserts BOTH numbers. */
export function budgetDb(db: D1Database) {
  const counts = { statements: 0, rowsRead: 0 };
  const wrapStmt = (st: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(st, {
      get(target, prop) {
        if (prop === 'bind') return (...a: unknown[]) => wrapStmt((target as any).bind(...a));
        if (prop === 'first' || prop === 'all' || prop === 'run') {
          return async (...a: unknown[]) => {
            counts.statements++;
            const res: any = await (target as any)[prop](...a);
            const rr = res?.meta?.rows_read;
            if (typeof rr === 'number') counts.rowsRead += rr;
            return res;
          };
        }
        return Reflect.get(target, prop);
      },
    });
  const proxy = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'prepare') return (sql: string) => wrapStmt((target as any).prepare(sql));
      // batch(): one D1Result per statement, each with its own meta.
      if (prop === 'batch') return async (stmts: D1PreparedStatement[]) => {
        counts.statements += stmts.length;
        const res: any[] = await (target as any).batch(stmts);
        for (const r of res) {
          const rr = r?.meta?.rows_read;
          if (typeof rr === 'number') counts.rowsRead += rr;
        }
        return res;
      };
      return Reflect.get(target, prop, receiver);
    },
  }) as D1Database;
  return { proxy, counts };
}

export async function applySchema(db: D1Database) {
  for (const stmt of schema.split(';').map((s: string) => s.replace(/\s+/g, ' ').trim()).filter(Boolean)) {
    await db.prepare(stmt).run();
  }
}
