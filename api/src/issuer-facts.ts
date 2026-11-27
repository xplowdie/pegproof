/**
 * What pegproof read about each issuer from its contracts and its published list, with the day (and
 * per chain the block) it was read and a source for every sentence. Curated in
 * curated/issuer-facts/*.json (Ondo and xStocks by scripts/issuer-facts.ts), compiled into
 * curated.gen.ts. Coinbase's answers (scripts/control-facts.ts, since B20 went public on 2026-11-26)
 * name its role holders and the number of listed tokens, read from Base.
 */
import type { ControlEvidence, Holder, QuestionId } from './control.js';
import { ISSUER_IDS, type IssuerId } from './pill-types.js';

/** Where an answer comes from: a document, or a contract read on a chain at a block. */
export interface AnswerSource {
  url: string;
  read_on: string;
  chain_id: number | null;
  contract: string | null;
  block: number | null;
}

/** One of the four design questions, answered: the evidence the colour comes from, in words, sourced. */
export interface ControlAnswer extends ControlEvidence {
  text: string;
  /** One short sentence (at most 110 characters) for the home's table; the issuer page shows `text`. */
  summary: string;
  sources: AnswerSource[];
  /** A dated record of use (control-facts --use): each line with the day and block it was read at. */
  uses?: { text: string; read_on: string; block: number }[];
}

export type DesignQuestion = Exclude<QuestionId, 'supply'>;
export const DESIGN_QUESTIONS: readonly DesignQuestion[] = ['create', 'change', 'freeze', 'multiplier'];

export interface IssuerFacts {
  issuer: IssuerId;
  read_on: string;
  /** `listed` null: not known, or not shown before launch (Coinbase). */
  chains: { chain_id: number; listed: number | null; with_supply: number | null; block: number | null }[];
  /** The one line the home's issuer row shows. */
  control: string;
  minting: { text: string; source: string };
  daily_cap: { text: string; source: string } | null;
  multiplier: { text: string; source: string };
  price_feeds: { name: string; source: string }[];
  reserves_line: string;
  /** The four design questions; null when nothing was read. */
  answers: Record<DesignQuestion, ControlAnswer> | null;
  /** The issuer publishes no address list: its contracts were found on chain (bStocks), how and when. */
  found_on_chain?: { method: string; chain_id: number; read_on: string; block: number; tokens: number };
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const VERDICT = /suspect|suspicious|official|fraud|scam|fake|malicious|counterfeit|\bsafe\b|recommend|risky|trust/i;

function fail(id: string, problem: string): never {
  throw new Error(`issuer facts: ${id}: ${problem}`);
}

const count = (v: unknown) => v === null || (Number.isInteger(v) && (v as number) >= 0);

function sourced(id: string, field: string, v: any): { text: string; source: string } {
  if (typeof v?.text !== 'string' || !v.text) fail(id, `${field}.text must be non-empty`);
  if (typeof v.source !== 'string' || !v.source.startsWith('https://')) fail(id, `${field}.source must be https`);
  if (VERDICT.test(v.text)) fail(id, `${field} uses a verdict word`);
  return { text: v.text, source: v.source };
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const KINDS: readonly Holder['kind'][] = ['eoa', 'multisig', 'timelock', 'unknown'];
const intOrNull = (v: unknown) => v === null || Number.isInteger(v);

function holderOf(id: string, field: string, h: any): Holder {
  if (typeof h?.address !== 'string' || !ADDRESS.test(h.address)) fail(id, `${field}: a holder address must be 0x and 40 hex`);
  if (!Number.isInteger(h.chain_id)) fail(id, `${field}: a holder needs a chain_id`);
  if (typeof h.role !== 'string' || !h.role) fail(id, `${field}: a holder needs a role`);
  if (!KINDS.includes(h.kind)) fail(id, `${field}: a holder kind must be one of ${KINDS.join(', ')}`);
  if (!intOrNull(h.threshold) || !intOrNull(h.delay_s)) fail(id, `${field}: threshold and delay_s are integers or null`);
  const base: Holder = { address: h.address, chain_id: h.chain_id, role: h.role, kind: h.kind, threshold: h.threshold, delay_s: h.delay_s };
  if (h.upgrader === undefined) return base;
  const u = h.upgrader;
  if (typeof u?.address !== 'string' || !ADDRESS.test(u.address) || !KINDS.includes(u.kind) || (u.admin !== null && (typeof u.admin !== 'string' || !ADDRESS.test(u.admin))))
    fail(id, `${field}: a holder's upgrader needs a 0x and 40 hex address, a kind among ${KINDS.join(', ')} and an admin address or null`);
  return { ...base, upgrader: { address: u.address, kind: u.kind, admin: u.admin } };
}

function answerOf(id: string, q: DesignQuestion, a: any): ControlAnswer {
  const field = `answers.${q}`;
  if (a?.possible !== null && typeof a?.possible !== 'boolean') fail(id, `${field}.possible must be true, false or null`);
  if (typeof a.text !== 'string' || !a.text) fail(id, `${field}.text must be non-empty`);
  if (VERDICT.test(a.text)) fail(id, `${field} uses a verdict word`);
  if (typeof a.summary !== 'string' || !a.summary || a.summary.length > 110) fail(id, `${field}.summary must be one short sentence, 1 to 110 characters`);
  if (VERDICT.test(a.summary)) fail(id, `${field}.summary uses a verdict word`);
  if (!Array.isArray(a.holders) || !Array.isArray(a.sources)) fail(id, `${field}: holders and sources must be lists`);
  if (a.possible !== null && a.sources.length === 0) fail(id, `${field}: a reading needs at least one source`);
  const sources = a.sources.map((src: any): AnswerSource => {
    if (typeof src?.url !== 'string' || !src.url.startsWith('https://')) fail(id, `${field}: every source url must be https`);
    if (typeof src.read_on !== 'string' || !DAY.test(src.read_on)) fail(id, `${field}: every source needs a read_on day`);
    if (!intOrNull(src.chain_id) || !intOrNull(src.block)) fail(id, `${field}: a source's chain_id and block are integers or null`);
    if (src.contract !== null && !(typeof src.contract === 'string' && ADDRESS.test(src.contract))) fail(id, `${field}: a source contract must be 0x and 40 hex, or null`);
    return { url: src.url, read_on: src.read_on, chain_id: src.chain_id, contract: src.contract, block: src.block };
  });
  let limit: ControlAnswer['limit'] = null;
  if (a.limit !== null) {
    if (typeof a.limit?.text !== 'string' || !a.limit.text || !Array.isArray(a.limit.changers)) fail(id, `${field}.limit needs a text and changers`);
    if (VERDICT.test(a.limit.text)) fail(id, `${field}.limit uses a verdict word`);
    limit = { text: a.limit.text, changers: a.limit.changers.map((h: any) => holderOf(id, `${field}.limit`, h)) };
  }
  const answer: ControlAnswer = { possible: a.possible, holders: a.holders.map((h: any) => holderOf(id, field, h)), limit, text: a.text, summary: a.summary, sources };
  if (a.uses === undefined) return answer;
  if (!Array.isArray(a.uses)) fail(id, `${field}.uses must be a list`);
  const uses = a.uses.map((u: any) => {
    if (typeof u?.text !== 'string' || !u.text || typeof u.read_on !== 'string' || !DAY.test(u.read_on) || !Number.isInteger(u.block)) fail(id, `${field}.uses: each needs a text, a read_on day and a block`);
    if (VERDICT.test(u.text)) fail(id, `${field}.uses uses a verdict word`);
    return { text: u.text, read_on: u.read_on, block: u.block };
  });
  return { ...answer, uses };
}

function answersOf(id: string, raw: any): IssuerFacts['answers'] {
  if (raw === null) return null;
  if (typeof raw !== 'object') fail(id, 'answers must be an object or null');
  const out = {} as Record<DesignQuestion, ControlAnswer>;
  for (const q of DESIGN_QUESTIONS) out[q] = answerOf(id, q, raw[q]);
  return out;
}

export function validateIssuerFacts(v: unknown): IssuerFacts[] {
  if (!Array.isArray(v)) fail('file', 'must be a list');
  const seen = new Set<string>();
  return v.map((raw: any): IssuerFacts => {
    const id = raw?.issuer;
    if (!ISSUER_IDS.includes(id)) fail(String(id), 'issuer is not one of the five');
    if (seen.has(id)) fail(id, 'duplicate issuer');
    seen.add(id);
    if (typeof raw.read_on !== 'string' || !DAY.test(raw.read_on)) fail(id, 'read_on must be a YYYY-MM-DD day');
    if (!Array.isArray(raw.chains) || raw.chains.length === 0) fail(id, 'chains must be a non-empty list');
    for (const c of raw.chains) {
      if (!Number.isInteger(c?.chain_id) || !count(c.listed) || !count(c.with_supply) || !count(c.block)) fail(id, 'each chain needs a chain_id and counts or null');
    }
    for (const text of [raw.control, raw.reserves_line]) {
      if (typeof text !== 'string' || !text) fail(id, 'control and reserves_line must be non-empty');
      if (VERDICT.test(text)) fail(id, 'uses a verdict word');
    }
    if (!Array.isArray(raw.price_feeds)) fail(id, 'price_feeds must be a list');
    return {
      issuer: id,
      read_on: raw.read_on,
      chains: raw.chains.map((c: any) => ({ chain_id: c.chain_id, listed: c.listed, with_supply: c.with_supply, block: c.block })),
      control: raw.control,
      minting: sourced(id, 'minting', raw.minting),
      daily_cap: raw.daily_cap === null ? null : sourced(id, 'daily_cap', raw.daily_cap),
      multiplier: sourced(id, 'multiplier', raw.multiplier),
      price_feeds: raw.price_feeds.map((f: any) => {
        const s = sourced(id, 'price_feeds', { text: f?.name, source: f?.source });
        return { name: s.text, source: s.source };
      }),
      reserves_line: raw.reserves_line,
      answers: answersOf(id, raw.answers),
      ...(raw.found_on_chain === undefined ? {} : { found_on_chain: foundOnChain(id, raw.found_on_chain) }),
    };
  });
}

function foundOnChain(id: string, f: any): NonNullable<IssuerFacts['found_on_chain']> {
  if (typeof f?.method !== 'string' || !f.method || VERDICT.test(f.method)) fail(id, 'found_on_chain.method must be a sentence without a verdict word');
  if (!Number.isInteger(f.chain_id) || !Number.isInteger(f.block) || !Number.isInteger(f.tokens) || f.tokens < 1) fail(id, 'found_on_chain needs a chain_id, a block and a token count');
  if (typeof f.read_on !== 'string' || !DAY.test(f.read_on)) fail(id, 'found_on_chain.read_on must be a YYYY-MM-DD day');
  return { method: f.method, chain_id: f.chain_id, read_on: f.read_on, block: f.block, tokens: f.tokens };
}
