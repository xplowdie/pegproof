/**
 * The Minters history pass (scripts/minters-history.ts): every Robinhood mint from the first block to
 * through_block, checked against each token's emission set once. History does not change, so the
 * pass is not repeated; R2 checks every mint after it. A token listed after the pass has unchecked
 * history until the pass is run again (its address is then missing from `tokens`).
 */
export interface MintersHistory {
  through_block: number;
  through_time: string;
  read_at: string;
  /** Registry tokens whose mints up to through_block were read, lowercase. */
  tokens: string[];
  /** Registry tokens whose mints cannot be checked (mintsCheckable false: 'direct-mint'), with or without mints. */
  no_emission_set: string[];
  /** Mints outside the token's emission set, oldest first. */
  outside: { token: string; tx_hash: string; log_index: number; block: number; to: string; value: string }[];
}

const ADDRESS = /^0x[0-9a-f]{40}$/;
const TX = /^0x[0-9a-f]{64}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

function fail(problem: string): never {
  throw new Error(`minters history: ${problem}`);
}

export function validateMintersHistory(v: unknown): MintersHistory {
  const h = v as MintersHistory;
  if (!h || !Number.isInteger(h.through_block) || h.through_block <= 0) fail('through_block must be a positive integer');
  if (typeof h.through_time !== 'string' || !ISO.test(h.through_time)) fail('through_time must be an ISO time');
  if (typeof h.read_at !== 'string' || !ISO.test(h.read_at)) fail('read_at must be an ISO time');
  if (!Array.isArray(h.tokens) || !h.tokens.every((t) => ADDRESS.test(t))) fail('tokens must be lowercase addresses');
  const tokens = new Set(h.tokens);
  if (!Array.isArray(h.no_emission_set) || !h.no_emission_set.every((t) => tokens.has(t))) fail('no_emission_set must be tokens');
  if (!Array.isArray(h.outside)) fail('outside must be a list');
  for (const o of h.outside) {
    if (!tokens.has(o.token)) fail(`outside mint of ${o.token}: not in tokens`);
    if (typeof o.tx_hash !== 'string' || !TX.test(o.tx_hash)) fail(`outside mint ${o.tx_hash}: tx_hash must be 0x and 64 lowercase hex digits`);
    if (!Number.isInteger(o.log_index) || o.log_index < 0) fail(`outside mint ${o.tx_hash}: log_index`);
    if (!Number.isInteger(o.block) || o.block > h.through_block) fail(`outside mint ${o.tx_hash}: block after through_block`);
    if (!ADDRESS.test(o.to)) fail(`outside mint ${o.tx_hash}: to must be a lowercase address`);
    if (!/^\d+$/.test(o.value)) fail(`outside mint ${o.tx_hash}: value must be a raw integer`);
  }
  return h;
}
