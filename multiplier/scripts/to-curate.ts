/**
 * The multiplier changes that still need a corporate action or a review, oldest first, with what
 * curation needs to look up: the stock, when the change took effect (New York day), the ratio, the
 * transactions. Read-only.
 *   CF_D1_READ_TOKEN=... npx tsx scripts/to-curate.ts --events <hypersync.json> | --db <id>
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { validateCorporateActions } from '../../registry/src/corporate-actions.js';
import { multiplierVerdict } from '../../registry/src/multiplier-verdict.js';
import { newYorkDay } from '../../registry/src/us-sessions.js';
import { readEvents, tickerOf } from './sources.js';

const read = await readEvents(process.argv.slice(2));
const file = validateCorporateActions(JSON.parse(readFileSync(fileURLToPath(new URL('../../curated/corporate-actions.json', import.meta.url).href), 'utf8')));
const open = multiplierVerdict(read.events, file, Date.now() / 1000)
  .flatMap((t) => t.changes)
  .filter((c) => c.state === 'open')
  .sort((a, b) => a.effective_at - b.effective_at);

const ratio = (from: string | null, to: string) => (from === null ? '?' : (Number((BigInt(to) * 1_000_000n) / BigInt(from)) / 1_000_000).toFixed(6));
for (const c of open) {
  const at = new Date(c.effective_at * 1000).toISOString().slice(0, 16).replace('T', ' ');
  console.log(`${c.underlying.padEnd(6)} ${tickerOf.get(c.token) ?? c.token}  NY ${newYorkDay(c.effective_at)}  (${at} UTC)  x${ratio(c.from, c.to)}  ${c.txs.map((t) => `${t.tx_hash}:${t.log_index}`).join(' ')}`);
}
console.log(`${open.length} changes to curate`);
