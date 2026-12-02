/**
 * POST /mcp: the MCP server. Methods: initialize, ping, tools/list, tools/call; notifications and
 * client responses are acknowledged with 202. Stateless: the Mcp-Session-Id it issues only carries
 * the client's declared name (protocol.ts), and a request without one is answered the same way.
 */
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import type { Env } from '../env.js';
import {
  MCP_MAX_BODY_BYTES,
  MCP_PROTOCOL_VERSIONS,
  MCP_SERVER_VERSION,
  decodeSession,
  encodeSession,
  rpcError,
  rpcResult,
  type RpcId,
  type ToolResult,
} from './protocol.js';
import { toolNamed, toolsFor } from './tools.js';
import { countUsage, uaProduct } from './usage.js';
import { paymentsOn } from '../payments.js';
import { solanaEnabled } from '../sol-read.js';

/** The server's instructions; the Solana tools are named only while they are listed (tools.ts toolsFor). */
export function instructions(solana: boolean): string {
  return `pegproof states what the chain shows about stock tokens on Robinhood Chain and Base${solana ? ' and, for xStocks and Ondo, on Solana' : ''}: whether an address is a token in Robinhood's list, another issuer's listed token or a known look-alike (check_address), which issuers' published lists include an address on every chain read, Coinbase's tokenized stocks on Base included (list_address_issuers), the addresses behind a ticker or company name (find_token${solana ? ', Solana mints included' : ''}), ${solana ? "who can mint, freeze, pause, move holders' tokens and change the multiplier of xStocks' and Ondo's tokens on Solana and what those keys did (get_solana_powers, get_solana_token), " : ''}and supply, issuance, incident and past-state data on Robinhood's tokens (get_token_summary, list_token_events, list_incidents, get_token_snapshot). Every tool is free, with no account and no key. It reports observations, not advice. The comparison of five issuers (Robinhood, Coinbase, Ondo, xStocks, bStocks) is free JSON outside MCP: GET https://pegproof.com/v1/issuers and /v1/stock/{ticker}.`;
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id, Retry-After',
};

/** CORS on every /mcp answer, including the 503 and 429 that the kill switch, the rows-read
 * guardian and the per-IP limiter send before this app runs (index.ts registers it ahead of them),
 * so a browser-hosted agent reads the status and Retry-After instead of an opaque error. */
export function mcpCors(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    if (c.req.path !== '/mcp') return;
    for (const [name, value] of Object.entries(CORS)) c.res.headers.set(name, value);
  };
}

function json(body: unknown, extra: Record<string, string> = {}, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...CORS, ...extra } });
}

/** A refused message: a JSON-RPC error body with a 4xx status, as the Streamable HTTP transport does. */
const refuse = (id: RpcId, code: number, message: string, status = 400) => json(rpcError(id, code, message), {}, status);

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** A paid call repeated is charged again, so a host must not retry it as if it had no effect. */
const annotations = (paid: boolean) => ({ readOnlyHint: true, idempotentHint: !paid, openWorldHint: true });

/** The tools; with payments on (payments.ts) a data tool says its price and is not idempotent. */
function listTools(payments: boolean, solana: boolean) {
  return {
    tools: toolsFor(solana).map((t) => {
      const charged = payments && t.paid;
      const description = charged ? `${t.description} Costs ${t.price} per call, paid with x402 (USDC on Base or Arbitrum One).` : t.description;
      return { name: t.name, title: t.title, description, inputSchema: t.inputSchema, annotations: annotations(charged) };
    }),
  };
}

/** Who is calling, for the usage counts: the name declared at initialize, carried in the session id. */
interface Caller {
  client: string;
  ua: string;
}

async function callTool(c: Context<{ Bindings: Env }>, id: RpcId, params: Record<string, unknown>, caller: Caller): Promise<Response> {
  const tool = toolNamed(params.name);
  if (!tool) return json(rpcError(id, -32602, `Unknown tool: ${String(params.name)}`));
  const args = params.arguments ?? {};
  if (!isObject(args)) return json(rpcError(id, -32602, 'arguments must be an object'));
  const meta = isObject(params._meta) ? params._meta : undefined;
  let result: ToolResult;
  try {
    result = await tool.run(args, { env: c.env, c, meta });
  } catch (error) {
    console.error(`mcp: tool ${tool.name} failed: ${error instanceof Error ? error.message : String(error)}`);
    result = { content: [{ type: 'text', text: 'Internal error.' }], isError: true, outcome: 'error', reason: 'internal' };
  }
  const { outcome, reason, ...sent } = result;
  await countUsage(c.env.DB, { method: 'tools/call', tool: tool.name, ...caller, outcome, reason }, new Date().toISOString());
  return json(rpcResult(id, sent));
}

export const mcpApp = new Hono<{ Bindings: Env }>();

mcpApp.options('/mcp', () =>
  new Response(null, {
    status: 204,
    headers: {
      ...CORS,
      'Access-Control-Allow-Methods': 'POST',
      'Access-Control-Allow-Headers': 'Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version',
      'Access-Control-Max-Age': '86400',
    },
  })
);

// No SSE stream and no session to end: every other method is refused.
mcpApp.on(['GET', 'DELETE', 'PUT', 'PATCH'], '/mcp', () =>
  new Response(JSON.stringify({ error: 'The MCP endpoint answers POST only.' }), {
    status: 405,
    headers: { 'Content-Type': 'application/json', Allow: 'POST, OPTIONS', ...CORS },
  })
);

/** The body as text, or null once it is larger than `cap`: a declared Content-Length over the cap is
 * refused unread, and a body without one is read only until the cap is passed, then cancelled. Never
 * buffering a large body whole keeps one client from exhausting the isolate's memory. */
async function readCapped(req: Request, cap: number): Promise<string | null> {
  const declared = Number(req.headers.get('Content-Length') ?? NaN);
  if (Number.isFinite(declared) && declared > cap) return null;
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

mcpApp.post('/mcp', async (c) => {
  const text = await readCapped(c.req.raw, MCP_MAX_BODY_BYTES);
  if (text === null) return refuse(null, -32600, 'Request too large.', 413);
  let msg: unknown;
  try {
    msg = JSON.parse(text);
  } catch {
    return refuse(null, -32700, 'Parse error.');
  }
  if (Array.isArray(msg)) return refuse(null, -32600, 'Batches are not supported.');
  if (!isObject(msg) || msg.jsonrpc !== '2.0') return refuse(null, -32600, 'Not a JSON-RPC 2.0 message.');
  const hasId = 'id' in msg;
  // MCP ids are strings or numbers, never null: an answer under any other id could not be matched to
  // its request, so the request is refused before anything runs (a paid call included).
  if (hasId && typeof msg.id !== 'string' && typeof msg.id !== 'number') return refuse(null, -32600, 'id must be a string or a number.');
  const id: RpcId = hasId ? (msg.id as string | number) : null;
  if (typeof msg.method !== 'string') {
    // A response to the server (an id with a result or an error) needs no answer; anything else is malformed.
    if (hasId && ('result' in msg || 'error' in msg)) return new Response(null, { status: 202, headers: CORS });
    return refuse(id, -32600, 'method must be a string.');
  }
  // A notification (no id) needs no answer.
  if (!hasId) return new Response(null, { status: 202, headers: CORS });
  const params = isObject(msg.params) ? msg.params : {};
  const caller: Caller = { client: decodeSession(c.req.header('Mcp-Session-Id')) ?? '(none)', ua: uaProduct(c.req.header('User-Agent')) };
  const nowIso = new Date().toISOString();

  switch (msg.method) {
    case 'initialize': {
      const asked = params.protocolVersion;
      const protocolVersion = (MCP_PROTOCOL_VERSIONS as readonly unknown[]).includes(asked) ? (asked as string) : MCP_PROTOCOL_VERSIONS[0];
      const clientInfo = isObject(params.clientInfo) ? params.clientInfo : {};
      const name = typeof clientInfo.name === 'string' && clientInfo.name !== '' ? clientInfo.name : '(none)';
      await countUsage(c.env.DB, { method: 'initialize', tool: '', client: name, ua: caller.ua, outcome: 'free' }, nowIso);
      return json(
        rpcResult(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'pegproof', title: 'pegproof', version: MCP_SERVER_VERSION },
          instructions: instructions(solanaEnabled(c.env)),
        }),
        { 'Mcp-Session-Id': encodeSession(name) }
      );
    }
    case 'ping':
      return json(rpcResult(id, {}));
    case 'tools/list':
      await countUsage(c.env.DB, { method: 'tools/list', tool: '', ...caller, outcome: 'free' }, nowIso);
      return json(rpcResult(id, listTools(paymentsOn(c.env), solanaEnabled(c.env))));
    case 'tools/call':
      return callTool(c, id, params, caller);
    default:
      return json(rpcError(id, -32601, `Method not found: ${msg.method}`));
  }
});
