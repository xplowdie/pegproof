/**
 * Every multiplier step between two hourly snapshots must have a change read from the events.
 *   CF_D1_READ_TOKEN=... npx tsx scripts/cross-check.ts --events <hypersync.json> | --db <id>
 */
import { effectiveChanges } from '../../registry/src/multiplier-verdict.js';
import { crossCheck } from '../src/cross-check.js';
import { readEvents, snapshotSteps, tickerOf } from './sources.js';

const read = await readEvents(process.argv.slice(2));
const result = crossCheck(effectiveChanges(read.events, Date.now() / 1000), await snapshotSteps());
console.log(`events from ${read.source}: ${read.events.length}; snapshot steps ${result.steps}; changes ${result.changes}`);
for (const s of result.unexplained) {
  console.log(`  unexplained: ${tickerOf.get(s.token) ?? s.token} ${new Date(s.from_time * 1000).toISOString()} -> ${new Date(s.to_time * 1000).toISOString()} (${s.from} -> ${s.to})`);
}
console.log(`cross-check: ${result.unexplained.length} unexplained`);
process.exit(result.unexplained.length === 0 ? 0 : 1);
