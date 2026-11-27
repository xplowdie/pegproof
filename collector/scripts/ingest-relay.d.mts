// Hand-written type declaration for ingest-relay.mjs's pure, exported functions — same pattern as
// attribute-emission.d.mts: lets a TS test import this plain ESM script with real types instead
// of an implicit `any` (TS's NodeNext resolution looks for a `.d.mts` alongside a `.mjs` of the
// same name automatically).

export interface IngestNextNoCursor {
  noCursor: true;
}

export interface IngestNextUpToDate {
  upToDate: true;
  cursor: number;
}

export interface IngestNextChunkAvailable {
  upToDate: false;
  fromBlock: string;
  toBlock: string;
  /** hash is null on the backfill lane, whose chunks need no block hash. */
  anchor: { number: string; hash: string | null };
  addresses?: string[];
  queries?: Array<Array<string | string[] | null>>;
}

export type IngestNextResponseBody = IngestNextNoCursor | IngestNextUpToDate | IngestNextChunkAvailable;

// Error classification + halving retry additions.

export declare const RPC_URL: string;

/** Pure classifier — see the .mjs module doc comment (on `isTransientRpcErrorMessage`) for the
 *  full rationale. */
export declare function isTransientRpcErrorMessage(message: string | undefined): boolean;

/** Pure classifier — see the .mjs module doc comment (on `isTooManyLogsMessage`) for the full
 *  rationale. */
export declare function isTooManyLogsMessage(message: string | undefined): boolean;

/** One paced, classified chain RPC call — see the .mjs module doc comment (on `rpcCall`) for the
 *  full transient/deterministic policy. Throws on failure (never rejects with a non-Error). */
export declare function rpcCall(method: string, params: unknown[]): Promise<unknown>;

export interface FetchChunkResult {
  logs: unknown[];
  toBlockHash: string;
  /** The range actually fetched — may differ from the `next` passed in when a halving retry
   *  fetched a smaller chunk from the server instead. */
  next: IngestNextChunkAvailable;
}

/** Fetches one chunk's logs, with the halving retry for a deterministic "too many logs" error —
 *  see the .mjs module doc comment (on `fetchChunk`) for the full mechanics. */
export declare function fetchChunk(next: IngestNextChunkAvailable, nextPath?: string): Promise<FetchChunkResult>;

/** One call to the worker's ops routes, with one retry when fetch() itself throws — see the .mjs
 *  doc comment (on `callWorker`). Resolves with whatever status the worker answered. */
export declare function callWorker(path: string, init?: RequestInit): Promise<{ status: number; body: any }>;

/** The backfill lane; never throws, every stop is a returned reason. */
export declare function backfillLane(maxChunks: number): Promise<{ chunksSent: number; inserted: number; stop: string }>;
