/**
 * The MCP wire format pegproof serves at /mcp: JSON-RPC 2.0 over Streamable HTTP, stateless, every
 * answer `application/json` (no SSE stream). The types every tool shares live here too.
 */
import type { Context } from 'hono';
import type { Env } from '../env.js';

/** Protocol versions answered, newest first: an initialize asking for one of them gets it back,
 * any other gets the newest. */
export const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;
export const MCP_SERVER_VERSION = '1.5.0';

/** A request body larger than this is refused before parsing: no tool takes more than a few fields. */
export const MCP_MAX_BODY_BYTES = 64 * 1024;

/** How a call ended, as the usage counts record it. */
export type Outcome = 'free' | 'challenged' | 'settled' | 'refused' | 'error';

/** Why a call ended in an error (mcp_errors): the caller's input, a token pegproof does not know, the
 * payment set-up or facilitator or a reading that is off or not readable (Solana), or a failure of
 * pegproof's own. */
export type ErrorReason = 'invalid_input' | 'not_found' | 'unavailable' | 'internal';

/** The reason for an HTTP route's error status: 404 not_found, other 4xx invalid_input, 503 unavailable
 * (a reading that is off or not readable), else internal. */
export function reasonOfStatus(status: number): ErrorReason {
  if (status === 404) return 'not_found';
  if (status === 503) return 'unavailable';
  return status >= 400 && status < 500 ? 'invalid_input' : 'internal';
}

export interface ToolResult {
  content: { type: 'text'; text: string }[];
  structuredContent?: unknown;
  isError?: boolean;
  _meta?: Record<string, unknown>;
  /** Kept server-side: stripped before the result is sent. */
  outcome: Outcome;
  /** Kept server-side, with an error: why the call failed. */
  reason?: ErrorReason;
}

export interface ToolContext {
  env: Env;
  c: Context<{ Bindings: Env }>;
  /** The call's `params._meta` (where an x402 payment travels). */
  meta: Record<string, unknown> | undefined;
}

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  /** The description while the Solana tools are listed (tools.ts toolsFor), when it names them. */
  solanaDescription?: string;
  inputSchema: Record<string, unknown>;
  paid: boolean;
  /** USD per call for a paid tool, from x402-prices.ts. */
  price?: string;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

/** A tool result whose text is the JSON of its structured content. */
export function jsonResult(data: unknown, outcome: Outcome, isError = false): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, ...(isError ? { isError: true } : {}), outcome };
}

/** A route answer as a tool result: its 200 body as the data, else its error message (never charged). */
export async function routeResult(res: Response, outcome: 'settled' | 'free'): Promise<ToolResult> {
  const body = (await res.json()) as { error?: string };
  return res.status === 200 ? jsonResult(body, outcome) : errorResult(body.error ?? `Request failed (${res.status}).`, reasonOfStatus(res.status));
}

/** An error result with a plain message: invalid input, a tool failure. Never charged. */
export function errorResult(message: string, reason: ErrorReason, outcome: Outcome = 'error'): ToolResult {
  return { content: [{ type: 'text', text: message }], isError: true, outcome, reason };
}

export type RpcId = string | number | null;

export function rpcResult(id: RpcId, result: unknown) {
  return { jsonrpc: '2.0' as const, id, result };
}

export function rpcError(id: RpcId, code: number, message: string) {
  return { jsonrpc: '2.0' as const, id, error: { code, message } };
}

const SESSION_PREFIX = 'v1.';
const CLIENT_NAME_MAX = 64;

function base64url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The Mcp-Session-Id issued at initialize: it carries the client's declared name, so a stateless
 * server can count later calls by client without storing anything. Visible ASCII only, as the
 * transport requires. */
export function encodeSession(clientName: string): string {
  return SESSION_PREFIX + base64url(new TextEncoder().encode(JSON.stringify({ c: clientName.slice(0, CLIENT_NAME_MAX) })));
}

/** The client name an Mcp-Session-Id carries, or null for a missing or foreign id. */
export function decodeSession(header: string | undefined): string | null {
  if (!header || !header.startsWith(SESSION_PREFIX)) return null;
  const b64 = header.slice(SESSION_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(b64)) return null;
  try {
    const bin = atob(b64.replace(/-/g, '+').replace(/_/g, '/'));
    const parsed = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0))));
    return typeof parsed?.c === 'string' ? parsed.c.slice(0, CLIENT_NAME_MAX) : null;
  } catch {
    return null;
  }
}
