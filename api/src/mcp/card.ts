/**
 * The MCP server's card: what /.well-known/mcp.json serves (a draft convention agents already ask
 * for) and, without `title` and `tools`, what api/mcp/server.json publishes to the official MCP
 * registry. One source for the name, description, version and endpoint.
 */
import { DEFAULT_ORIGIN } from '../render/format.js';
import { MCP_PROTOCOL_VERSIONS, MCP_SERVER_VERSION } from './protocol.js';
import { toolsFor } from './tools.js';

export const MCP_SERVER_NAME = 'com.pegproof/pegproof';
/** At most 100 characters (the registry's limit). */
export const MCP_SERVER_DESCRIPTION = 'Free stock token checks: address lookups across issuers, supply and events on Robinhood Chain';

/** With payments on (payments.ts) the data tools carry their price; the Solana tools are named only
 * while the Solana reading is on. */
export function mcpServerCard(payments = false, solana = false) {
  return {
    name: MCP_SERVER_NAME,
    title: 'pegproof',
    version: MCP_SERVER_VERSION,
    description: MCP_SERVER_DESCRIPTION,
    websiteUrl: DEFAULT_ORIGIN,
    remotes: [{ type: 'streamable-http' as const, url: `${DEFAULT_ORIGIN}/mcp` }],
    tools: toolsFor(solana).map((t) => (payments && t.paid ? { name: t.name, paid: true, price: t.price } : { name: t.name, paid: false })),
  };
}

/** The Server Card extension's v1 schema (SEP-2127, experimental-ext-server-card). */
export const SERVER_CARD_SCHEMA = 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json';

/** SEP-2127's Server Card, served at <streamable-http-url>/server-card (/mcp/server-card): the identity
 * and the remote endpoint only. The extension leaves tools to tools/list, so unlike mcpServerCard() it
 * names none; the identity fields are mcpServerCard()'s, so the two cards cannot disagree. */
export function serverCard() {
  return {
    $schema: SERVER_CARD_SCHEMA,
    name: MCP_SERVER_NAME,
    version: MCP_SERVER_VERSION,
    description: MCP_SERVER_DESCRIPTION,
    title: 'pegproof',
    websiteUrl: DEFAULT_ORIGIN,
    icons: [{ src: `${DEFAULT_ORIGIN}/icon-256.png`, mimeType: 'image/png', sizes: ['256x256'] }],
    remotes: [{ type: 'streamable-http' as const, url: `${DEFAULT_ORIGIN}/mcp`, supportedProtocolVersions: [...MCP_PROTOCOL_VERSIONS] }],
  };
}
