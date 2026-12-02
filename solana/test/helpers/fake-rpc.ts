/** What the tick tests share: an env with example RPC URLs and the fixture account served for a mint. */
import { SOLANA_MINTS } from '../../src/lists.gen.js';
import type { Env } from '../../src/env.js';
import type { RawAccount } from '../../src/core/types.js';
import chunk from '../fixtures/mints-chunk.json' with { type: 'json' };
import aaplon from '../fixtures/mint-aaplon.json' with { type: 'json' };

export const HELIUS = 'https://helius.example/?api-key=K1';
export const CHAINSTACK = 'https://chainstack.example/K2';

export const testEnv = (db: D1Database): Env => ({ DB: db, SOLANA_RPC: HELIUS, SOLANA_RPC_2: CHAINSTACK });

const issuerOf = new Map(SOLANA_MINTS.map((m) => [m.mint, m.issuer]));
const X = (chunk as { value: RawAccount[] }).value;
const O = (aaplon as { value: RawAccount }).value;

/** A fresh copy of a recorded account for the i-th mint of a request: AAPLon's for Ondo mints, the
 * recorded xStocks chunk's (cycled) for the rest. */
export const accountFor = (mint: string, i: number): RawAccount => structuredClone(issuerOf.get(mint) === 'ondo' ? O : X[i % X.length]);

export const rpcReply = (id: number, result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id, result }));
