/**
 * What a new copy of Ondo's and xStocks' lists changes, row by row: the tokens (ISSUER_LISTS_JSON) and the
 * Solana mints (SOLANA_LISTED_JSON) of api/src/issuer-lists.gen.ts at a git ref against the working tree.
 * Rows are matched by issuer and address (lowercase) or mint (case kept), so a list served in another
 * order is no change. Local, no network; run after `npm run lists:fetch && npm run gen`.
 *
 *   npx tsx api/scripts/lists-diff.ts [ref]     (ref: default HEAD)
 *   exit 0: no row added, removed or changed; 1: rows changed (printed); 2: not readable
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

type Row = Record<string, unknown>;
export interface RowsDiff {
  before: number;
  after: number;
  added: Row[];
  removed: Row[];
  changed: { before: Row; after: Row }[];
}
export interface ListsDiff {
  tokens: RowsDiff;
  solana: RowsDiff;
  changes: number;
}

function rowsOf(src: string, name: string): Row[] {
  const m = new RegExp(`export const ${name} = (".*?");\\n`, 's').exec(src);
  if (!m) throw new Error(`no ${name} in the generated source`);
  const cols = JSON.parse(JSON.parse(m[1]!) as string) as Record<string, unknown[]>;
  const keys = Object.keys(cols);
  return (cols[keys[0]!] ?? []).map((_, i) => Object.fromEntries(keys.map((k) => [k, cols[k]![i]])));
}

function diffRows(before: Row[], after: Row[], key: (r: Row) => string): RowsDiff {
  const a = new Map(before.map((r) => [key(r), r]));
  const b = new Map(after.map((r) => [key(r), r]));
  const same = (x: Row, y: Row) => JSON.stringify(x) === JSON.stringify(y);
  return {
    before: before.length,
    after: after.length,
    added: [...b].filter(([k]) => !a.has(k)).map(([, r]) => r),
    removed: [...a].filter(([k]) => !b.has(k)).map(([, r]) => r),
    changed: [...b].filter(([k, r]) => a.has(k) && !same(a.get(k)!, r)).map(([k, r]) => ({ before: a.get(k)!, after: r })),
  };
}

export function diffLists(beforeSrc: string, afterSrc: string): ListsDiff {
  const tokens = diffRows(rowsOf(beforeSrc, 'ISSUER_LISTS_JSON'), rowsOf(afterSrc, 'ISSUER_LISTS_JSON'), (r) => `${r.issuer} ${String(r.address).toLowerCase()}`);
  const solana = diffRows(rowsOf(beforeSrc, 'SOLANA_LISTED_JSON'), rowsOf(afterSrc, 'SOLANA_LISTED_JSON'), (r) => `${r.issuer} ${r.mint}`);
  const n = (d: RowsDiff) => d.added.length + d.removed.length + d.changed.length;
  return { tokens, solana, changes: n(tokens) + n(solana) };
}

export function formatListsDiff(d: ListsDiff): string[] {
  if (d.changes === 0) return [`no row added, removed or changed (${d.tokens.after} tokens, ${d.solana.after} Solana mints)`];
  const out: string[] = [];
  // label: the row's identity, as matched; detail: added to it for a row added or removed.
  const section = (title: string, r: RowsDiff, label: (row: Row) => string, detail: (row: Row) => string) => {
    if (r.added.length + r.removed.length + r.changed.length === 0) return;
    out.push(`${title}: ${r.added.length} added, ${r.removed.length} removed, ${r.changed.length} changed (${r.before} -> ${r.after})`);
    for (const row of r.added) out.push(`  + ${label(row)}${detail(row)}`);
    for (const row of r.removed) out.push(`  - ${label(row)}${detail(row)}`);
    for (const { before, after } of r.changed) {
      const fields = Object.keys(after).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
      out.push(`  ~ ${label(before)}: ${fields.map((k) => `${k} ${JSON.stringify(before[k])} -> ${JSON.stringify(after[k])}`).join('; ')}`);
    }
  };
  section('tokens', d.tokens, (r) => `${r.issuer} ${r.symbol} ${r.address}`, (r) => ` chains ${(r.chain_ids as number[]).join(', ')}`);
  section('Solana mints', d.solana, (r) => `${r.issuer} ${r.symbol} ${r.mint}`, () => '');
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const ref = process.argv[2] ?? 'HEAD';
  const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
  const path = 'api/src/issuer-lists.gen.ts';
  try {
    const before = execFileSync('git', ['show', `${ref}:${path}`], { cwd: root, maxBuffer: 64 * 1024 * 1024 }).toString();
    const d = diffLists(before, readFileSync(join(root, path), 'utf8'));
    for (const line of formatListsDiff(d)) console.log(line);
    process.exitCode = d.changes === 0 ? 0 : 1;
  } catch (e) {
    console.error(`lists-diff: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 2;
  }
}
