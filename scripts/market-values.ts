/**
 * Reads each issuer's market value from CoinGecko's RWA issuer data (one request per issuer, no key)
 * into curated/market-values.json, with the source's own time and the hash of the raw responses.
 * Run before each release; a refused request stops the run (no retries beyond one).
 *   npx tsx scripts/market-values.ts
 */
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { COINGECKO_ISSUER_IDS, validateMarketValues, type MarketValues } from '../api/src/market-values.js';
import { ISSUER_IDS, type IssuerId } from '../api/src/pill-types.js';

const BASE = 'https://api.coingecko.com/api/v3/rwas/issuers/';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function read(id: string): Promise<string> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(BASE + id, { headers: { 'user-agent': 'pegproof-market-values/1', accept: 'application/json' } });
    if (res.ok) return res.text();
    console.warn(`${id}: HTTP ${res.status}${attempt === 0 ? '; retrying once' : ''}`);
    await sleep(3000);
  }
  throw new Error(`${id}: refused twice; stopped`);
}

const raw: string[] = [];
const values = {} as Record<IssuerId, number | null>;
const times: string[] = [];
for (const issuer of ISSUER_IDS) {
  const text = await read(COINGECKO_ISSUER_IDS[issuer]);
  raw.push(text);
  const body = JSON.parse(text) as { market_cap?: number; updated_at?: string };
  values[issuer] = typeof body.market_cap === 'number' ? body.market_cap : null;
  if (body.updated_at) times.push(body.updated_at);
  await sleep(1500);
}
const file: MarketValues = validateMarketValues({
  source: 'CoinGecko',
  source_url: 'https://docs.coingecko.com/reference/rwa-overview',
  read_at: new Date().toISOString(),
  data_time: new Date(Math.min(...times.map((t) => Date.parse(t)))).toISOString(),
  sha256: createHash('sha256').update(raw.join('\n')).digest('hex'),
  values,
});
writeFileSync(fileURLToPath(new URL('../curated/market-values.json', import.meta.url).href), JSON.stringify(file, null, 2) + '\n');
console.log(JSON.stringify(file.values));
