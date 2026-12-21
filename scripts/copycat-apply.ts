// `npm run copycat:apply [-- REPORT.json]`: copies the catalogue entries the copycat watch decided by
// rule (the report JSON's `toCatalogue`) into registry/data/known_impostors.json. Without an argument
// it takes the newest report in .superpowers/copycat. An address already catalogued, or in the
// registry, is skipped. Then tests and a commit; no worker reads the catalogue, so the entries go public
// with the next push of the source export.

import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CatalogueEntry } from './copycat-watch.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The catalogue with `add` appended, minus what it already holds or the registry lists as official. */
export function mergeCatalogue(catalogue: readonly CatalogueEntry[], add: readonly CatalogueEntry[], official: ReadonlySet<string>):
  { merged: CatalogueEntry[]; added: CatalogueEntry[]; skipped: { address: string; why: string }[] } {
  const have = new Set(catalogue.map((e) => e.address.toLowerCase()));
  const added: CatalogueEntry[] = [];
  const skipped: { address: string; why: string }[] = [];
  for (const e of add) {
    const a = e.address.toLowerCase();
    if (official.has(a)) skipped.push({ address: e.address, why: 'in the registry (official)' });
    else if (have.has(a)) skipped.push({ address: e.address, why: 'already catalogued' });
    else { added.push(e); have.add(a); }
  }
  return { merged: [...catalogue, ...added], added, skipped };
}

async function main() {
  const dir = path.join(ROOT, '.superpowers/copycat');
  const arg = process.argv[2];
  const report = arg ? path.resolve(arg) : path.join(dir, (await readdir(dir)).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().at(-1)!);
  const add = ((JSON.parse(await readFile(report, 'utf8')) as { toCatalogue?: CatalogueEntry[] }).toCatalogue ?? []);
  const file = path.join(ROOT, 'registry/data/known_impostors.json');
  const catalogue = JSON.parse(await readFile(file, 'utf8')) as CatalogueEntry[];
  const official = new Set((JSON.parse(await readFile(path.join(ROOT, 'registry/data/robinhood-chain.json'), 'utf8')) as { address: string }[])
    .map((e) => e.address.toLowerCase()));
  const { merged, added, skipped } = mergeCatalogue(catalogue, add, official);
  if (added.length > 0) await writeFile(file, JSON.stringify(merged, null, 2) + '\n');
  for (const e of added) console.log(`added   ${e.classification.padEnd(8)} ${e.ticker.padEnd(6)} ${e.address} ${JSON.stringify(e.name)}`);
  for (const s of skipped) console.log(`skipped ${s.address}: ${s.why}`);
  console.log(`${path.basename(report)}: ${added.length} added, ${skipped.length} skipped. Next: tests, commit.`);
}

if (path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1] ?? '')) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
