/** Every tool the MCP server lists, free ones first. */
import { checkAddressTool, findTokenTool, listAddressIssuersTool } from './free-tools.js';
import { PAID_TOOLS } from './paid-tools.js';
import type { ToolDef } from './protocol.js';

export const TOOLS: readonly ToolDef[] = [checkAddressTool, listAddressIssuersTool, findTokenTool, ...PAID_TOOLS];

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
