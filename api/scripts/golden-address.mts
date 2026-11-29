/**
 * Writes test/fixtures/address-golden.json: today's exact answers of /v1/address and the MCP address
 * tools, so a later change that alters one byte of them fails address-golden.test.ts. Run it only to
 * accept a deliberate change of those answers:
 *
 *   npx tsx scripts/golden-address.mts
 *
 * A .mts file, outside both typecheck projects: it loads Worker code (D1 types) from Node.
 */
import { writeFileSync } from 'node:fs';
import { addressAnswer } from '../src/address.js';
import { findTokenTool } from '../src/mcp/free-tools.js';
import { IMPOSTORS, OTHER_ISSUER_LOOK_ALIKES, OTHER_ISSUER_TOKENS, REGISTRY } from '../src/registry.gen.js';

export const UNKNOWN_ADDRESS = '0x1111111111111111111111111111111111111111';
export const FIND_QUERIES = ['TSLA', 'tesla', 'NVDA', 'Nvidia', 'NVDAon', 'MSTRon', 'TSLAx', 'ondo', 'zzzz'];

const addresses = [
  ...REGISTRY.map((e) => e.address),
  ...IMPOSTORS.map((i) => i.address),
  ...OTHER_ISSUER_TOKENS.map((t) => t.address),
  ...OTHER_ISSUER_LOOK_ALIKES.map((l) => l.address),
  UNKNOWN_ADDRESS,
].map((a) => a.toLowerCase());

const answers: Record<string, string> = {};
for (const a of [...new Set(addresses)].sort()) answers[a] = JSON.stringify(addressAnswer(a, null));

const find: Record<string, string> = {};
for (const q of FIND_QUERIES) {
  const result = await findTokenTool.run({ query: q }, { env: {} } as never);
  find[q] = JSON.stringify(result.structuredContent);
}

const out = new URL('../test/fixtures/address-golden.json', import.meta.url);
writeFileSync(out, JSON.stringify({ addresses: answers, find_token: find }, null, 1) + '\n');
console.log(`${Object.keys(answers).length} addresses, ${FIND_QUERIES.length} find_token queries -> ${out.pathname}`);
