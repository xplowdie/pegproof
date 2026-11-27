/** GET /v1/issuers: the home's five issuer rows as JSON, each figure with its source and as-of. */
import { ISSUER_FACTS, MARKET_VALUES } from './curated.gen.js';
import type { Comparison } from './comparison.js';
import { issuerRows, shownValues } from './comparison.js';
import type { IssuerId, PillName } from './pill-types.js';
import type { ControlRecordJson } from './reads.js';
import { checksJson, type PillJson } from './stock-json.js';

export interface IssuerJson {
  id: IssuerId;
  name: string;
  value: number | null;
  value_source: { source: string; url: string; data_time: string; checked_by_pegproof: false };
  pills: Record<PillName, PillJson>;
  facts_read_on: string | null;
  /** Robinhood's record of use as the collector read it (its role registry's events); null for the
   * others, whose uses pegproof does not read yet, and before the collector has read it. */
  record_of_use: ControlRecordJson | null;
}

export function issuersJson(c: Comparison): { issuers: IssuerJson[] } {
  const shown = shownValues(c, MARKET_VALUES);
  return {
    issuers: issuerRows(c).map((r) => ({
      id: r.id,
      name: r.name,
      value: shown.values[r.id],
      value_source: { source: shown.source, url: shown.source_url, data_time: shown.data_time, checked_by_pegproof: false },
      pills: checksJson(r.pills)!,
      facts_read_on: ISSUER_FACTS.find((f) => f.issuer === r.id)?.read_on ?? null,
      record_of_use: r.id === 'robinhood' ? (c.data.snapshot?.control ?? null) : null,
    })),
  };
}
