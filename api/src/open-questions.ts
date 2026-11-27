/**
 * Open questions: what pegproof looked at and cannot explain yet, shown as a blue "?" pill item with
 * what pegproof did and since when. Matched to findings by explicit tokens and transactions, never by
 * counterparty. An entry can also be red (an exception pegproof shows with its transactions) or green
 * (explained by a public source or the issuer's answer). Curated in curated/open-questions.json.
 */
import { ISSUER_IDS, PILL_NAMES, type IssuerId, type PillName } from './pill-types.js';

export interface OpenQuestion {
  id: string;
  issuer: IssuerId;
  /** null: about the issuer row, not one pill. */
  pill: PillName | null;
  state: 'open' | 'red' | 'green';
  tokens: string[];
  txs: string[];
  title: string;
  detail: string;
  since: string;
  /** What pegproof did, with dates; at least one while open. */
  actions: { date: string; what: string }[];
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TX = /^0x[0-9a-f]{64}$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const VERDICT = /suspect|suspicious|official|fraud|scam|fake|malicious|counterfeit|\bsafe\b|recommend|risky|trust/i;

function fail(id: string, problem: string): never {
  throw new Error(`open questions: ${id}: ${problem}`);
}

export function validateOpenQuestions(v: unknown): OpenQuestion[] {
  if (!Array.isArray(v)) fail('file', 'must be a list');
  const ids = new Set<string>();
  return v.map((raw: any): OpenQuestion => {
    const id = typeof raw?.id === 'string' && raw.id ? raw.id : fail('?', 'id must be a non-empty string');
    if (ids.has(id)) fail(id, 'duplicate id');
    ids.add(id);
    if (!ISSUER_IDS.includes(raw.issuer)) fail(id, 'issuer is not one of the five');
    if (raw.pill !== null && !PILL_NAMES.includes(raw.pill)) fail(id, 'pill must be one of the five, or null');
    if (!['open', 'red', 'green'].includes(raw.state)) fail(id, 'state must be open, red or green');
    if (!Array.isArray(raw.tokens) || !raw.tokens.every((t: unknown) => typeof t === 'string' && ADDRESS.test(t))) fail(id, 'tokens must be lowercase addresses');
    if (!Array.isArray(raw.txs) || !raw.txs.every((t: unknown) => typeof t === 'string' && TX.test(t))) fail(id, 'txs must be 0x and 64 lowercase hex digits');
    if (typeof raw.since !== 'string' || !DAY.test(raw.since)) fail(id, 'since must be a YYYY-MM-DD day');
    if (!Array.isArray(raw.actions)) fail(id, 'actions must be a list');
    for (const a of raw.actions) {
      if (typeof a?.date !== 'string' || !DAY.test(a.date) || typeof a.what !== 'string' || !a.what) fail(id, 'each action needs a day and what was done');
    }
    if (raw.state === 'open' && raw.actions.length === 0) fail(id, 'an open question needs actions: what pegproof did');
    for (const text of [raw.title, raw.detail, ...raw.actions.map((a: { what: string }) => a.what)]) {
      if (typeof text !== 'string' || !text) fail(id, 'title and detail must be non-empty');
      if (VERDICT.test(text)) fail(id, 'uses a verdict word');
    }
    return { id, issuer: raw.issuer, pill: raw.pill, state: raw.state, tokens: raw.tokens, txs: raw.txs, title: raw.title, detail: raw.detail, since: raw.since, actions: raw.actions };
  });
}
