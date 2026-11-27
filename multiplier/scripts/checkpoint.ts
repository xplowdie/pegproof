/**
 * The 11-20 checkpoint for the Multiplier pill: ship it only when the reader is fresh, the cross-check
 * finds every snapshot step, and SOXX's split has a primary source. Exits 0 only on "ship".
 *   CF_D1_READ_TOKEN=... npx tsx scripts/checkpoint.ts --db <pegproof-multiplier id>
 *   (--events <hypersync.json> before the reader is deployed: then the reader condition fails)
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { validateCorporateActions } from '../../registry/src/corporate-actions.js';
import { effectiveChanges, multiplierVerdict } from '../../registry/src/multiplier-verdict.js';
import { crossCheck } from '../src/cross-check.js';
import { readEvents, snapshotSteps } from './sources.js';

const MAX_BEHIND_MIN = 60;
const now = Date.now() / 1000;
const read = await readEvents(process.argv.slice(2));
const file = validateCorporateActions(JSON.parse(readFileSync(fileURLToPath(new URL('../../curated/corporate-actions.json', import.meta.url).href), 'utf8')));

const failed: string[] = [];
if (read.cursorTime) {
  const behind = Math.round((now * 1000 - Date.parse(read.cursorTime)) / 60_000);
  console.log(`reader: last_block ${read.lastBlock}, ${behind} min behind`);
  if (behind > MAX_BEHIND_MIN) failed.push('reader behind');
} else {
  console.log(`reader: not deployed (events from ${read.source})`);
  failed.push('reader not deployed');
}

const cross = crossCheck(effectiveChanges(read.events, now), await snapshotSteps());
console.log(`cross-check: ${cross.unexplained.length} unexplained (${cross.steps} snapshot steps, ${cross.changes} changes)`);
if (cross.unexplained.length > 0) failed.push('cross-check');

const soxx = file.actions.some((a) => a.underlying === 'SOXX' && a.kind === 'split' && a.sources.some((s) => s.kind === 'primary'));
console.log(`SOXX primary source: ${soxx ? 'yes' : 'no'}`);
if (!soxx) failed.push('SOXX primary source');

const changes = multiplierVerdict(read.events, file, now).flatMap((t) => t.changes);
const count = (state: string) => changes.filter((c) => c.state === state).length;
console.log(`changes: ${count('green')} green, ${count('red')} red, ${count('open')} open, ${count('pending')} pending`);

console.log(failed.length === 0 ? 'verdict: ship' : `verdict: ship grey (${failed.join(', ')})`);
process.exit(failed.length === 0 ? 0 : 1);
