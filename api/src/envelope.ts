import type { TokenSummaryRow } from './reads.js';
import { marketState } from '../../collector/src/market-calendar.js';

export type Coverage = 'complete' | 'partial' | 'gap';

/**
 * The envelope every data route wraps its payload in. `state_as_of_*` dates the wrapped `data`
 * (null when never measured); `ledger_as_of_block` is the token's materialized ledger watermark,
 * never the chain cursor, and `ledger_coverage` grades it over 24h and 7 days. /docs states the
 * same contract for API users.
 */
export interface Envelope<T> {
  data: T;
  state_as_of_block: number | null;
  state_as_of_time: string | null;
  ledger_as_of_block: number;
  ledger_coverage: { h24: Coverage; d7: Coverage };
  market_state: 'open' | 'closed' | 'holiday';
  flags: string[];
}

/** An Envelope plus a `citation` block: the free /v1/series* routes only (the paid routes keep the
 * plain Envelope). /docs documents the fields. `cite_as` carries the day the body was generated. */
export interface CitableEnvelope<T> extends Envelope<T> {
  citation: {
    schema_version: '1';
    license: 'CC-BY-4.0';
    publisher: 'pegproof';
    canonical_url: string;
    cite_as: string;
    methodology_url: string;
    source: string;
  };
}

/** Builds an Envelope; fields not given take the "nothing known about a token" defaults (no
 * watermark yet, coverage gap). `market_state` is always the current one. */
export function buildEnvelope<T>(data: T, fields: Partial<Omit<Envelope<T>, 'data' | 'market_state'>> = {}): Envelope<T> {
  return {
    data,
    state_as_of_block: fields.state_as_of_block ?? null,
    state_as_of_time: fields.state_as_of_time ?? null,
    ledger_as_of_block: fields.ledger_as_of_block ?? 0,
    ledger_coverage: fields.ledger_coverage ?? { h24: 'gap', d7: 'gap' },
    market_state: marketState(new Date().toISOString()),
    flags: fields.flags ?? [],
  };
}

const COVERAGE_RANK: Record<Coverage, number> = { complete: 0, partial: 1, gap: 2 };
const worstOf = (a: Coverage, b: Coverage): Coverage => (COVERAGE_RANK[a] >= COVERAGE_RANK[b] ? a : b);

/** The ledger fields of an envelope about many tokens (/v1/series, the incidents feed): the WEAKEST
 * token's, lowest watermark and worst coverage per window, so the envelope never claims more than
 * every token supports. With no rows: watermark 0, coverage complete (the manifest's long-standing
 * answer; the incidents feed keeps buildEnvelope's defaults instead). */
export function weakestLedger(rows: readonly { ledger_as_of_block: number; ledger_coverage_24h: Coverage; ledger_coverage_7d: Coverage }[]) {
  return {
    ledger_as_of_block: rows.length ? Math.min(...rows.map((r) => r.ledger_as_of_block)) : 0,
    ledger_coverage: rows.reduce(
      (acc, r) => ({ h24: worstOf(acc.h24, r.ledger_coverage_24h), d7: worstOf(acc.d7, r.ledger_coverage_7d) }),
      { h24: 'complete' as Coverage, d7: 'complete' as Coverage }
    ),
  };
}

/** The envelope fields a token's summary row supplies. */
export function summaryFields(s: TokenSummaryRow) {
  return {
    state_as_of_block: s.state_as_of_block,
    state_as_of_time: s.state_as_of_time,
    ledger_as_of_block: s.ledger_as_of_block,
    ledger_coverage: { h24: s.ledger_coverage_24h, d7: s.ledger_coverage_7d },
    flags: JSON.parse(s.flags) as string[],
  };
}

/** Every error response is `{error}` JSON, never a bare thrown exception. */
export function errorJson(message: string, status: number): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

/** Opaque events cursor: base64url JSON {b, l}. decodeCursor returns null (a 400) on any malformed input. */
export function encodeCursor(block: number, logIndex: number): string {
  return btoa(JSON.stringify({ b: block, l: logIndex })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function decodeCursor(raw: string): { block: number; logIndex: number } | null {
  try {
    const json = JSON.parse(atob(raw.replace(/-/g, '+').replace(/_/g, '/')));
    if (typeof json?.b !== 'number' || typeof json?.l !== 'number') return null;
    return { block: json.b, logIndex: json.l };
  } catch {
    return null;
  }
}
