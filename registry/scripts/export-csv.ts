import { readFile, writeFile } from 'node:fs/promises';
import { registryChainCsv } from '../src/csv.js';
import type { RegistryRecord } from '../src/types.js';

const records = JSON.parse(await readFile(new URL('../data/robinhood-chain.json', import.meta.url), 'utf8')) as RegistryRecord[];
await writeFile(new URL('../data/robinhood-chain.csv', import.meta.url), registryChainCsv(records));
console.log(`wrote ${records.length} rows`);
