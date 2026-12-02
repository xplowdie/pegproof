/** Every tool the MCP server has, free ones first. */
import { checkAddressTool, findTokenTool, listAddressIssuersTool } from './free-tools.js';
import { PAID_TOOLS } from './paid-tools.js';
import type { ToolDef } from './protocol.js';
import { getSolanaPowersTool, getSolanaTokenTool } from './solana-tools.js';

const SOLANA_TOOLS: readonly ToolDef[] = [getSolanaPowersTool, getSolanaTokenTool];

export const TOOLS: readonly ToolDef[] = [checkAddressTool, listAddressIssuersTool, findTokenTool, ...SOLANA_TOOLS, ...PAID_TOOLS];

/** The tools the server shows (tools/list, the server card, llms.txt, /docs/mcp): the Solana ones only
 * while the Solana reading is on (sol-read.ts solanaEnabled). */
const WITHOUT_SOLANA: readonly ToolDef[] = TOOLS.filter((t) => !SOLANA_TOOLS.includes(t));
/** With Solana listed, the tools that send a Solana question to get_solana_token say so. */
const WITH_SOLANA: readonly ToolDef[] = TOOLS.map((t) => (t.solanaDescription ? { ...t, description: t.solanaDescription } : t));
export function toolsFor(solana: boolean): readonly ToolDef[] {
  return solana ? WITH_SOLANA : WITHOUT_SOLANA;
}

/** The paid tools' names until 2026-11-17, still answered by tools/call (never listed), so a client
 * configured with them keeps working: every name is now verb_noun (Glama's naming score). */
export const LEGACY_TOOL_NAMES: Readonly<Record<string, string>> = {
  token_summary: 'get_token_summary',
  token_events: 'list_token_events',
  incidents: 'list_incidents',
  token_snapshot: 'get_token_snapshot',
};

/** The tool a tools/call name asks for: a listed name, or a legacy one. */
export function toolNamed(name: unknown): ToolDef | undefined {
  if (typeof name !== 'string') return undefined;
  const listed = Object.hasOwn(LEGACY_TOOL_NAMES, name) ? LEGACY_TOOL_NAMES[name] : name;
  return TOOLS.find((t) => t.name === listed);
}
