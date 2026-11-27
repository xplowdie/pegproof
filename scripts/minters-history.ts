/**
 * The Minters history pass: every Robinhood mint from the first block to the site snapshot's block,
 * checked once against each token's emission set (the rule R2 uses), written to
 * curated/minters-history.json. Read-only. Run again after a token with earlier history is listed.
 *   CF_D1_READ_TOKEN=... npx tsx scripts/minters-history.ts
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { validateMintersHistory, type MintersHistory } from '../api/src/minters-history.js';
import { d1Query, PEGPROOF_DB } from './d1-read.js';
import { buildMintersHistory, classifyMintGroups, type RegistryLike } from './minters-history-core.js';

const path = (rel: string) => fileURLToPath(new URL(rel, import.meta.url).href);
const chain = JSON.parse(readFileSync(path('../registry/data/robinhood-chain.json'), 'utf8')) as {
  address: string;
  ticker: string;
  emission_mechanism: string;
  treasury_addresses?: string[];
}[];
const registry: RegistryLike[] = chain.map((t) => ({ address: t.address, ticker: t.ticker, emission: t.emission_mechanism, treasuries: t.treasury_addresses ?? [] }));

const [snap] = await d1Query<{ block: number; time: string }>(
  PEGPROOF_DB,
  "SELECT json_extract(json, '$.as_of_block') AS block, json_extract(json, '$.as_of_time') AS time FROM public_site_snapshot WHERE id = 1"
);
if (!snap) throw new Error('no site snapshot');
const groups = await d1Query<{ token: string; to: string; mints: number }>(
  PEGPROOF_DB,
  `SELECT t.address AS token, lower(e.to_addr) AS "to", COUNT(*) AS mints
     FROM events e JOIN tokens t ON t.id = e.token_id
    WHERE e.kind = 'mint' AND e.block <= ? GROUP BY 1, 2`,
  [snap.block]
);
const { outsidePairs, noSet } = classifyMintGroups(groups, registry);
const outside: MintersHistory['outside'] = [];
for (const p of outsidePairs) {
  const rows = await d1Query<MintersHistory['outside'][number]>(
    PEGPROOF_DB,
    `SELECT lower(t.address) AS token, e.tx_hash, e.log_index, e.block, lower(e.to_addr) AS "to", e.value
       FROM events e JOIN tokens t ON t.id = e.token_id
      WHERE e.kind = 'mint' AND e.block <= ? AND lower(t.address) = ? AND lower(e.to_addr) = ?`,
    [snap.block, p.token, p.to]
  );
  outside.push(...rows);
}

const history = validateMintersHistory(
  buildMintersHistory({ throughBlock: snap.block, throughTime: snap.time, readAt: new Date().toISOString(), registry, outside })
);
writeFileSync(path('../curated/minters-history.json'), JSON.stringify(history, null, 2) + '\n');
const ticker = new Map(registry.map((r) => [r.address.toLowerCase(), r.ticker]));
console.log(`through block ${history.through_block} (${history.through_time}): ${groups.reduce((n, g) => n + g.mints, 0)} mints in ${groups.length} (token, recipient) pairs`);
console.log(`no emission set: ${noSet.map((a) => ticker.get(a)).join(', ')}`);
console.log(`outside the emission set: ${history.outside.length} mints (${[...new Set(history.outside.map((o) => `${ticker.get(o.token)} -> ${o.to}`))].join('; ')})`);
