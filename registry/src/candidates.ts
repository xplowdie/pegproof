import type { Candidate } from './types.js';

const CHAIN_BY_NAME: Record<string, number> = { robinhood: 4663, arbitrum: 42161 };

export function parseSeed(json: string, sourceUrl: string): Candidate[] {
  const doc = JSON.parse(json) as {
    tokens: { ticker?: string | null; address: string; chainId: number; official?: boolean;
      source_class?: 'docs' | 'catalog'; redact_name?: boolean; source?: string }[];
  };
  return doc.tokens.map(t => ({
    chainId: t.chainId, address: t.address as Candidate['address'],
    // Prefer the entry's own per-token provenance (e.g. the CDN icon URL each seed record was
    // actually extracted from) over the file-level fallback — never stamp a file-level URL onto
    // an entry that carries its own truthful source. Fall back to sourceUrl only when the entry
    // itself doesn't declare one (e.g. known-colliders.json entries, which have no per-entry source).
    ticker: t.ticker ?? undefined, hintOfficial: t.official === true, source: 'seed',
    sourceUrl: t.source ?? sourceUrl,
    sourceClass: t.source_class,
    ...(t.redact_name === true ? { redactName: true } : {}),
  }));
}

export function parseDuneCsv(csv: string, sourceUrl: string): Candidate[] {
  const [header, ...rows] = csv.trim().split('\n');
  const cols = header.split(',').map(h => h.trim().toLowerCase());
  const iChain = cols.findIndex(c => c.includes('blockchain') || c.includes('chain'));
  const iAddr = cols.findIndex(c => c.includes('address'));
  const iTicker = cols.findIndex(c => c.includes('symbol') || c.includes('ticker'));
  if (iChain < 0 || iAddr < 0) throw new Error(`unrecognized CSV header: ${header}`);
  const out: Candidate[] = [];
  for (const row of rows) {
    if (!row.trim()) continue;
    const cells = row.split(',');
    const chainId = CHAIN_BY_NAME[cells[iChain]?.trim().toLowerCase() ?? ''];
    const address = cells[iAddr]?.trim();
    if (!chainId || !/^0x[0-9a-fA-F]{40}$/.test(address ?? '')) continue;   // skip rows we cannot trust
    out.push({ chainId, address: address as Candidate['address'],
      ticker: iTicker >= 0 ? cells[iTicker]?.trim() : undefined, source: 'dune', sourceUrl });
  }
  return out;
}

export function dedupe(cands: Candidate[]): Candidate[] {
  const byKey = new Map<string, Candidate>();
  for (const c of cands) {
    const key = `${c.chainId}:${c.address.toLowerCase()}`;
    const prev = byKey.get(key);
    if (!prev || (prev.source === 'dune' && c.source === 'seed')) byKey.set(key, c);
  }
  return [...byKey.values()];
}
