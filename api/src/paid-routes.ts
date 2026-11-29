/**
 * The four x402-paid JSON routes, as a gate-free Hono app: index.ts puts the x402 v2 gate
 * (x402-gate.ts) in front, tests mount it bare. Token resolution costs 0 D1. x402 never settles a status >= 400, so unknown
 * tickers and the impostor answers of /events and /snapshot are free; ambiguous-ticker candidates
 * and /token's impostor answer are 200s and are billed. docs.ts tells callers so.
 */
import { Hono, type MiddlewareHandler } from 'hono';
import type { Env } from './env.js';
import { buildEnvelope, summaryFields, errorJson, encodeCursor, decodeCursor, decodeIdCursor, encodeIdCursor, weakestLedger, type Envelope } from './envelope.js';
import {
  readTokenSummary,
  readEventsPage,
  readIncidents,
  readLedgerCoverages,
  historyOf,
  isIncidentScope,
  type IncidentRow,
  type IncidentScope,
  readSnapshotAtOrBefore,
  queryLimit,
  EVENTS_PAGE_MAX,
  INCIDENTS_PAGE_MAX,
} from './reads.js';
import { impostorsOf, resolveToken } from './resolve.js';
import { REGISTRY, type RegistryEntry, type ImpostorEntry } from './registry.gen.js';

const DEFAULT_EVENTS_LIMIT = 20;
const DEFAULT_INCIDENTS_LIMIT = 20;

function jsonEnvelope<T>(data: T, fields: Partial<Omit<Envelope<T>, 'data' | 'market_state'>> = {}): Response {
  return new Response(JSON.stringify(buildEnvelope(data, fields)), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

export function unknownMessage(param: string, suggestions: readonly string[]): string {
  const suffix = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(', ')}.` : '';
  return `Unknown token: "${param}".${suffix}`;
}

export function candidateSummaries(candidates: readonly RegistryEntry[]) {
  return candidates.map((c) => ({ ticker: c.ticker, name: c.name, address: c.address }));
}

function impostorSummary(entry: ImpostorEntry) {
  return {
    ticker: entry.ticker,
    name: entry.name,
    address: entry.address,
    classification: entry.classification,
    evidence: entry.evidence,
  };
}

/** A ticker as the registry spells them (today 1-5 of [A-Z0-9]; dots and dashes allowed for a
 * class suffix such as BRK.B), any case. */
const CANONICAL_TICKER = /^[A-Za-z0-9][A-Za-z0-9.-]{0,15}$/;
const CANONICAL_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/**
 * Whether a token param (paid or free route) is in canonical form: exactly a ticker or a 20-byte address,
 * nothing to trim. resolveToken trims its input, so without this check a param carrying an encoded
 * line terminator (`ADBE%0A`), which the x402 v1 route regexes did not match (their `.` stopped at a
 * line terminator) while Hono's `[^/]+` does, reached a paid handler without payment and still
 * resolved to the real token. Kept under v2 as a second, independent layer.
 */
/** A whole address exactly as the routes accept it: `0x` (lowercase) and 40 hex digits. */
export function isCanonicalAddress(param: string): boolean {
  return CANONICAL_ADDRESS.test(param);
}

export function isCanonicalTokenParam(param: string): boolean {
  return CANONICAL_ADDRESS.test(param) || CANONICAL_TICKER.test(param);
}

/** Every character a canonical paid path can contain (see paidSurfaceGuard), plus `:`, `{` and `}`:
 * x402 Bazaar catalogs publish a route's template (`/api/v1/token/:param`), x402scan probes the
 * OpenAPI one (`/api/v1/token/{param}`, sent as %7Bparam%7D), both literally, so they must reach the
 * gate's 402, not a 400. The handler then refuses the template with a 400, which is never settled. */
const SAFE_PAID_PATH = /^[A-Za-z0-9._\/:{}-]*$/;
/** The longest real paid path is 63 characters (`/api/v1/token/<42-char address>/events`). The x402
 * library's path matcher backtracks quadratically on long paths, so anything past this bound is
 * refused before the gate runs. */
const MAX_PAID_PATH = 128;

/**
 * Defense in depth for the x402 gate: refuses with a 400 any `/api/v1/` request whose path contains
 * a character outside [A-Za-z0-9._/:{}-]. `c.req.path` is Hono's decoded path and every check reads
 * it; within that set no `%` is left to decode again and there is no line terminator, so the gate
 * (isPaidPath, x402-gate.ts), the library's matcher and Hono see the same path, split into the same
 * segments. isPaidPath compiles the paid patterns as Hono does (anchored, case-sensitive, `:param` =
 * one non-empty segment, strict trailing slash), so it gates exactly the paths Hono routes to a paid
 * handler, and x402 v2's own matcher (case-insensitive, `//` collapsed, trailing `/` dropped) quotes
 * a superset of those. So no request can reach a paid handler without the payment requirement, and
 * no path Hono would 404 is quoted (test/paid-routes.test.ts checks both over path shapes in the
 * set). Registered on '*' and testing the path itself: a Hono '/api/v1/*' mount compiles to a
 * pattern of its own and must not be trusted to agree either.
 */
export function paidSurfaceGuard(): MiddlewareHandler {
  return async (c, next) => {
    const path = c.req.path;
    if (path.startsWith('/api/v1/') && (path.length > MAX_PAID_PATH || !SAFE_PAID_PATH.test(path))) {
      return errorJson('Invalid request path.', 400);
    }
    await next();
  };
}

/** Resolves `param` to a registry entry, or returns the response for every other outcome: 400 for a
 * non-canonical param (never trimmed into a token, see isCanonicalTokenParam), 404 for an unknown
 * ticker, a candidates envelope for an ambiguous one, `onImpostor` for an impostor. */
function resolveOrRespond(
  param: string,
  entries: readonly RegistryEntry[],
  onImpostor: (entry: ImpostorEntry) => Response
): RegistryEntry | Response {
  if (!isCanonicalTokenParam(param)) {
    return errorJson('Invalid token: expected a ticker or a 0x-prefixed 40-hex-digit contract address.', 400);
  }
  const resolution = resolveToken(param, entries);
  if (resolution.kind === 'unknown') return errorJson(unknownMessage(param, resolution.suggestions), 404);
  if (resolution.kind === 'candidates') return jsonEnvelope({ candidates: candidateSummaries(resolution.candidates) });
  if (resolution.kind === 'impostor') return onImpostor(resolution.entry);
  return resolution.entry;
}

/** `?cursor=`: null for the first page (absent or empty), the decoded keyset, or the 400 for a
 * malformed one. */
function parseCursorWith<T>(url: URL, decode: (raw: string) => T | null): T | null | Response {
  const cursorParam = url.searchParams.get('cursor');
  if (cursorParam === null || cursorParam === '') return null;
  return decode(cursorParam) ?? errorJson(`Invalid cursor: "${cursorParam}".`, 400);
}
const parseCursor = (url: URL) => parseCursorWith(url, decodeCursor);
const parseIdCursor = (url: URL) => parseCursorWith(url, decodeIdCursor);

/** `?token=`: absent or empty is every token. */
const tokenParamOf = (url: URL): string | null => url.searchParams.get('token') || null;

/** `?type=`: integrity by default; an unknown type is a 400, never replaced by the default (a caller
 * charged for the default instead of what they asked for is worse off than with an error). */
function parseIncidentScope(url: URL): IncidentScope | Response {
  const typeParam = url.searchParams.get('type');
  if (typeParam === null) return 'integrity';
  return isIncidentScope(typeParam) ? typeParam : errorJson(`Invalid type: "${typeParam}" (accepted values: integrity, operational, all).`, 400);
}

/** `?block=`: required, decimal digits only. Number() would read '' and ' ' as 0, '0x10' as 16 and
 * '1e3' as 1000, and the caller would pay for a block they did not ask for. */
function parseBlock(url: URL): number | Response {
  const blockParam = url.searchParams.get('block');
  if (blockParam === null) return errorJson('The "block" parameter is required (e.g. ?block=64000000).', 400);
  const maxBlock = /^[0-9]{1,16}$/.test(blockParam) ? Number(blockParam) : NaN;
  return Number.isSafeInteger(maxBlock) ? maxBlock : errorJson(`Invalid block: "${blockParam}".`, 400);
}

/** The 404 a token route gives a known impostor: it has no `what` here, and its classification is one call away. */
const impostorRefusal = (what: string) => (param: string, impostor: ImpostorEntry) =>
  errorJson(`"${param}" is a known impostor with no ${what} tracked by this project. Its classification is available at GET /api/v1/token/${impostor.address}.`, 404);
const eventsImpostor = impostorRefusal('event ledger');
const incidentsImpostor = impostorRefusal('incidents');
const snapshotImpostor = impostorRefusal('balance history');

/** The refusal a paid route answers before any D1 read, or null when the input would be served
 * (an ambiguous ticker's candidates and /token's impostor answer are served, and billed). The MCP
 * paid tools check this before taking a payment, so a refused input never reaches the facilitator. */
function refused(res: unknown): Response | null {
  return res instanceof Response && res.status >= 400 ? res : null;
}
const OK_UNUSED = (): Response => new Response(null, { status: 200 });

export function tokenInputError(param: string, entries: readonly RegistryEntry[] = REGISTRY): Response | null {
  return refused(resolveOrRespond(param, entries, OK_UNUSED));
}

export function eventsInputError(param: string, url: URL, entries: readonly RegistryEntry[] = REGISTRY): Response | null {
  return refused(parseCursor(url)) ?? refused(resolveOrRespond(param, entries, (impostor) => eventsImpostor(param, impostor)));
}

export function incidentsInputError(url: URL, entries: readonly RegistryEntry[] = REGISTRY): Response | null {
  const token = tokenParamOf(url);
  return (
    refused(parseIncidentScope(url)) ??
    refused(parseIdCursor(url)) ??
    (token === null ? null : refused(resolveOrRespond(token, entries, (impostor) => incidentsImpostor(token, impostor))))
  );
}

export function snapshotInputError(param: string, url: URL, entries: readonly RegistryEntry[] = REGISTRY): Response | null {
  return refused(parseBlock(url)) ?? refused(resolveOrRespond(param, entries, (impostor) => snapshotImpostor(param, impostor)));
}

/** `GET /api/v1/token/{addr|ticker}`: the summary row and the token's known impostors. Budget: 1 D1
 * statement for a token, 0 otherwise. */
export async function tokenRoute(
  env: Env,
  param: string,
  entries: readonly RegistryEntry[] = REGISTRY
): Promise<Response> {
  const entry = resolveOrRespond(param, entries, (impostor) => jsonEnvelope({ impostor: impostorSummary(impostor) }));
  if (entry instanceof Response) return entry;

  const summary = await readTokenSummary(env.DB, entry.address);
  const impostors = impostorsOf(entry.address).map(impostorSummary);
  if (!summary) {
    return jsonEnvelope({ ticker: entry.ticker, address: entry.address, name: entry.name, materialized: false, impostors });
  }
  const proof = historyOf(summary);
  return jsonEnvelope(
    {
      ticker: summary.ticker,
      address: summary.address,
      name: entry.name,
      total_supply: summary.total_supply,
      treasury_balance: summary.treasury_balance,
      ui_multiplier: summary.ui_multiplier,
      events_24h: summary.events_24h,
      events_7d: summary.events_7d,
      // The hourly full-history check, with the block it compared at: without it an assistant reads "no
      // open flags" as "the full history matches". /v1/series keeps its own shape.
      history: proof && { ...proof, snap_block: summary.history_snap_block ?? null },
      impostors,
    },
    summaryFields(summary)
  );
}

/** `GET /api/v1/token/{...}/events?limit<=100&cursor=`: events newest first, keyset-paginated by an
 * opaque cursor. Budget: 2 D1 statements for a token, 0 otherwise; a full 100-event page measured
 * ~203 rows_read. An empty cursor (`?cursor=`) is the first page, as if absent; a malformed one is
 * a 400 before any read (never settled: x402 settles only statuses below 400). */
export async function eventsRoute(
  env: Env,
  param: string,
  url: URL,
  entries: readonly RegistryEntry[] = REGISTRY
): Promise<Response> {
  const cursor = parseCursor(url);
  if (cursor instanceof Response) return cursor;
  const capped = queryLimit(url, DEFAULT_EVENTS_LIMIT, EVENTS_PAGE_MAX);

  const entry = resolveOrRespond(param, entries, (impostor) => eventsImpostor(param, impostor));
  if (entry instanceof Response) return entry;

  const summary = await readTokenSummary(env.DB, entry.address);
  if (!summary) {
    return jsonEnvelope({ ticker: entry.ticker, address: entry.address, events: [], next_cursor: null });
  }

  const rows = await readEventsPage(env.DB, summary.token_id, capped, cursor);
  // Only a full page can have a next one.
  const last = rows[rows.length - 1];
  const nextCursor = rows.length === capped && last ? encodeCursor(last.block, last.log_index) : null;

  return jsonEnvelope(
    {
      ticker: summary.ticker,
      address: summary.address,
      events: rows.map((r) => ({
        block: r.block,
        log_index: r.log_index,
        tx_hash: r.tx_hash,
        kind: r.kind,
        value: r.value,
        from_addr: r.from_addr,
        to_addr: r.to_addr,
      })),
      next_cursor: nextCursor,
    },
    summaryFields(summary)
  );
}

/** The incidents feed's envelope fields (the weakest token), read at most once a minute per isolate: one
 * read of every token's summary per call would reach the rows-read guardian at about 140 calls a minute,
 * under the MCP limit, and the figures change every 10 minutes. No token summarised: the defaults. */
const LEDGER_TTL_MS = 60_000;
let ledgerCache: { at: number; fields: ReturnType<typeof weakestLedger> | Record<string, never> } | null = null;
async function incidentsLedger(db: D1Database) {
  const now = Date.now();
  if (ledgerCache && now - ledgerCache.at < LEDGER_TTL_MS) return ledgerCache.fields;
  const rows = await readLedgerCoverages(db);
  ledgerCache = { at: now, fields: rows.length ? weakestLedger(rows) : {} };
  return ledgerCache.fields;
}
export function __resetLedgerCacheForTest(): void {
  ledgerCache = null;
}

/** `GET /api/v1/incidents?limit<=100&type=integrity|operational|all`: incidents across every token,
 * newest first; `type` defaults to integrity. The envelope describes the weakest token, as /v1/series
 * does (`state_as_of_*` null: they date one token's balance); with no token summarised yet it keeps
 * the nothing-known defaults. Budget: 1 D1 statement (2 when the envelope's minute is up); a 100-row page
 * measured 150 rows_read with half the incidents tied to a token, plus one row per token for the envelope. */
export async function incidentsRoute(env: Env, url: URL, entries: readonly RegistryEntry[] = REGISTRY): Promise<Response> {
  const limit = queryLimit(url, DEFAULT_INCIDENTS_LIMIT, INCIDENTS_PAGE_MAX);
  // `limit` is clamped, but an unknown `type` is rejected: a caller charged for the default instead
  // of what they asked for is worse off than with an error, and 400s are never charged.
  const scope = parseIncidentScope(url);
  if (scope instanceof Response) return scope;
  const cursor = parseIdCursor(url);
  if (cursor instanceof Response) return cursor;
  const beforeId = cursor ?? undefined;
  // Only a full page can have a next one.
  const page = (rows: IncidentRow[]) => ({
    incidents: rows.map((r) => ({
      opened_at: r.opened_at,
      type: r.type,
      resolved: r.resolved === 1,
      window_from_block: r.window_from_block,
      window_to_block: r.window_to_block,
      ticker: r.ticker,
      address: r.address,
    })),
    next_cursor: rows.length === limit ? encodeIdCursor(rows[rows.length - 1]!.id) : null,
  });

  const token = tokenParamOf(url);
  if (token !== null) {
    const entry = resolveOrRespond(token, entries, (impostor) => incidentsImpostor(token, impostor));
    if (entry instanceof Response) return entry;
    // One token's incidents are described by that token's own figures, as on its other routes.
    const summary = await readTokenSummary(env.DB, entry.address);
    if (!summary) return jsonEnvelope({ ticker: entry.ticker, address: entry.address, incidents: [], next_cursor: null });
    const rows = await readIncidents(env.DB, limit, scope, { tokenId: summary.token_id, beforeId });
    return jsonEnvelope({ ticker: summary.ticker, address: summary.address, ...page(rows) }, summaryFields(summary));
  }

  const [rows, ledger] = await Promise.all([readIncidents(env.DB, limit, scope, { beforeId }), incidentsLedger(env.DB)]);
  return jsonEnvelope(page(rows), ledger);
}

/** `GET /api/v1/snapshot/{...}?block=N`: the newest finalized balance snapshot at or before block N.
 * Budget: 2 D1 statements for a token (3 rows_read measured), 0 otherwise. `block` is required, in
 * decimal digits: a missing or malformed one is a 400 before any read. */
export async function snapshotRoute(
  env: Env,
  param: string,
  url: URL,
  entries: readonly RegistryEntry[] = REGISTRY
): Promise<Response> {
  const maxBlock = parseBlock(url);
  if (maxBlock instanceof Response) return maxBlock;

  const entry = resolveOrRespond(param, entries, (impostor) => snapshotImpostor(param, impostor));
  if (entry instanceof Response) return entry;

  const summary = await readTokenSummary(env.DB, entry.address);
  if (!summary) {
    return jsonEnvelope({ ticker: entry.ticker, address: entry.address, block: maxBlock, snapshot: null });
  }

  const snap = await readSnapshotAtOrBefore(env.DB, summary.token_id, maxBlock);
  return jsonEnvelope(
    {
      ticker: summary.ticker,
      address: summary.address,
      block: maxBlock,
      snapshot: snap
        ? {
            block: snap.block,
            block_hash: snap.block_hash,
            ts: snap.ts,
            total_supply: snap.total_supply,
            treasury_balance: snap.treasury_balance,
            ui_multiplier: snap.ui_multiplier,
          }
        : null,
    },
    {
      ...summaryFields(summary),
      // state_as_of_* date the snapshot returned; the ledger fields stay the token's current ones.
      state_as_of_block: snap ? snap.block : null,
      state_as_of_time: snap ? snap.ts : null,
    }
  );
}

export const paidRoutesApp = new Hono<{ Bindings: Env }>();
paidRoutesApp.get('/api/v1/token/:param/events', (c) => eventsRoute(c.env, c.req.param('param'), new URL(c.req.url)));
paidRoutesApp.get('/api/v1/token/:param', (c) => tokenRoute(c.env, c.req.param('param')));
paidRoutesApp.get('/api/v1/incidents', (c) => incidentsRoute(c.env, new URL(c.req.url)));
paidRoutesApp.get('/api/v1/snapshot/:param', (c) => snapshotRoute(c.env, c.req.param('param'), new URL(c.req.url)));
