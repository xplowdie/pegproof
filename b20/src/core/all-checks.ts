import { adminCheck, allowanceCheck, mintPathCheck, multiplierCheck, rolesCheck, supplyCheck } from './checks.js';
import type { DecodedLog, StateFields } from './types.js';

export type CheckName = 'supply' | 'mint_path' | 'allowance' | 'roles' | 'multiplier' | 'admin';

export interface TokenInputs {
  token: string;
  /** The token's own logs. */
  tokenLogs: readonly DecodedLog[];
  /** The supply manager's logs that name this token. */
  managerLogs: readonly DecodedLog[];
  /** The supply manager's logs that name no token (upgrades, its own roles, the redeem policy). */
  globalManagerLogs: readonly DecodedLog[];
  /** Policy-registry logs; only this token's policy ids are used. */
  policyLogs: readonly DecodedLog[];
  state: StateFields;
  atBlock: number;
  /** Unix seconds at atBlock: whether a scheduled multiplier is still pending. */
  atTime: number;
}

/** The six checks for one token as of `atBlock`, the same in the Worker and in the rebuild script. */
export function computeChecks(i: TokenInputs): Record<CheckName, unknown> {
  const upTo = <T extends DecodedLog>(logs: readonly T[]) => logs.filter((l) => l.block <= i.atBlock);
  const tokenLogs = upTo(i.tokenLogs);
  const global = upTo(i.globalManagerLogs);
  const managerLogs = [...upTo(i.managerLogs), ...global];
  return {
    supply: supplyCheck(tokenLogs, i.state.total_supply, i.atBlock),
    mint_path: mintPathCheck(tokenLogs, managerLogs),
    allowance: allowanceCheck(managerLogs, i.token),
    roles: { token: rolesCheck(tokenLogs), supply_manager: rolesCheck(global) },
    multiplier: multiplierCheck(tokenLogs, { ...i.state, block_time: i.atTime }),
    admin: adminCheck(tokenLogs, managerLogs, upTo(i.policyLogs), i.token),
  };
}
