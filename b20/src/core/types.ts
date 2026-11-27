/**
 * Shapes shared by the B20 core. The core has no Cloudflare APIs and no secrets, so it can be
 * published with the rebuild script.
 */

/** A log as fetched, before decoding. Addresses lowercase; topics without the missing ones. */
export interface RawLog {
  block: number;
  /** Unix seconds. */
  blockTime: number;
  txHash: string;
  logIndex: number;
  address: string;
  topics: readonly string[];
  data: string;
  txFrom: string | null;
  txTo: string | null;
}

export type TokenEventName =
  | 'Transfer'
  | 'RoleGranted'
  | 'RoleRevoked'
  | 'RoleAdminChanged'
  | 'LastAdminRenounced'
  | 'Paused'
  | 'Unpaused'
  | 'PolicyUpdated'
  | 'SupplyCapUpdated'
  | 'Seized'
  | 'BurnedBlocked'
  | 'MultiplierUpdated'
  | 'UIMultiplierUpdated'
  | 'UIMultiplierUpdateCancelled'
  | 'Announcement'
  | 'EndAnnouncement';

export type SupplyManagerEventName =
  | 'Created'
  | 'Redeemed'
  | 'CallerConfigured'
  | 'CallerRemoved'
  | 'AllowanceReplenished'
  | 'MinimumRedeemableSharesUpdated'
  | 'RedeemPaused'
  | 'RedeemUnpaused'
  | 'RedeemPauserGranted'
  | 'RedeemPauserRevoked'
  | 'RedeemPolicyIdUpdated'
  | 'TokenRegistered'
  | 'TokenDeregistered'
  | 'Upgraded'
  | 'Initialized';

export type FactoryEventName = 'B20Created';

export type PolicyEventName =
  | 'PolicyCreated'
  | 'PolicyAdminStaged'
  | 'PolicyAdminUpdated'
  | 'AllowlistUpdated'
  | 'BlocklistUpdated'
  | 'CompositePolicyUpdated';

export type B20EventName = TokenEventName | SupplyManagerEventName | FactoryEventName | PolicyEventName;

export type ArgValue = string | string[] | boolean;

/** A decoded log: integers as decimal strings, addresses lowercase, bytes as lowercase hex. */
export interface DecodedLog {
  block: number;
  blockTime: number;
  txHash: string;
  logIndex: number;
  address: string;
  event: B20EventName;
  args: Record<string, ArgValue>;
  txFrom: string | null;
  txTo: string | null;
}

/** A token's pinned state, as read from the chain and as stored in b20_state. */
export interface StateFields {
  total_supply: string;
  ui_multiplier: string;
  new_ui_multiplier: string;
  effective_at: number;
}

export const STATE_FIELDS = ['total_supply', 'ui_multiplier', 'new_ui_multiplier', 'effective_at'] as const;
