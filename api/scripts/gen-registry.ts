/** Reads registry/data and registry/sources/other-issuers, writes src/registry.gen.ts and
 * public/registry.{json,csv}. Run: npm run gen. */
import { fileURLToPath } from 'node:url';
import { readFile, writeFile } from 'node:fs/promises';
import {
  sortChainByAddress,
  buildRegistry,
  buildImpostors,
  buildOtherIssuers,
  computeAsOf,
  buildRegistryJson,
  buildCsv,
  renderRegistryGenTs,
  type ChainRecord,
  type ImpostorRecord,
} from './registry-build.js';
import { loadOtherIssuers } from '../../registry/src/other-issuers.js';

const chainUrl = new URL('../../registry/data/robinhood-chain.json', import.meta.url);
const impostorsUrl = new URL('../../registry/data/known_impostors.json', import.meta.url);
const otherIssuersDir = new URL('../../registry/sources/other-issuers/', import.meta.url);

const chain = JSON.parse(await readFile(chainUrl, 'utf8')) as ChainRecord[];
const impostorsRaw = JSON.parse(await readFile(impostorsUrl, 'utf8')) as ImpostorRecord[];
const otherIssuerSources = await loadOtherIssuers(fileURLToPath(otherIssuersDir));

const sortedChain = sortChainByAddress(chain);
const registry = buildRegistry(sortedChain);
const impostors = buildImpostors(impostorsRaw);
const otherIssuers = buildOtherIssuers(otherIssuerSources, registry, impostors);

const asOf = computeAsOf(chain);

await writeFile(new URL('../src/registry.gen.ts', import.meta.url), renderRegistryGenTs(registry, impostors, asOf, otherIssuers));

const registryJson = buildRegistryJson(sortedChain, asOf);
await writeFile(new URL('../public/registry.json', import.meta.url), JSON.stringify(registryJson, null, 2) + '\n');

await writeFile(new URL('../public/registry.csv', import.meta.url), buildCsv(registryJson.tokens));

console.log(
  `gen-registry: wrote ${registry.length} registry entries, ${impostors.length} impostor entries, ` +
    `${otherIssuers.tokens.length} other-issuer tokens, ${otherIssuers.lookAlikes.length} other-issuer look-alikes, ` +
    `${registryJson.tokens.length} public rows (as_of ${asOf})`
);
