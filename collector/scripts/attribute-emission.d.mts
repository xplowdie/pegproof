// Hand-written type declaration for attribute-emission.mjs's pure, exported functions — lets
// registry/test/attribute-emission.test.ts (and any other TS consumer) import this plain ESM
// script with real types instead of an implicit `any` (TS's NodeNext resolution looks for a
// `.d.mts` alongside a `.mjs` of the same name automatically).

export declare const MIN_MINT_SHARE: number;
export declare const MIN_MINT_EVENTS: number;
export declare const MAX_TRANSFER_SHARE_AFTER_BACKFILL: number;
export declare const ROBINHOOD_EMISSION_ADDRESSES: readonly string[];

export interface MintDestinationGroup {
  to_addr: string;
  cnt: number;
  from_block: number;
  to_block: number;
}

export interface AttributionResult {
  address: string;
  count: number;
  totalCount: number;
  share: number;
  fromBlock: number;
  toBlock: number;
}

/** An emission attribution: one dominant address, or the members of ROBINHOOD_EMISSION_ADDRESSES that received mints. */
export interface EmissionAttributionResult extends AttributionResult {
  addresses: string[];
  viaKnownSet?: true;
  parts?: { address: string; count: number; fromBlock: number; toBlock: number }[];
}

/** Pure attribution rule — see the .mjs module doc comment for the full rationale. */
export declare function attributeEmission(groups: MintDestinationGroup[] | undefined): EmissionAttributionResult | null;

export interface BurnOriginGroup {
  from_addr: string;
  cnt: number;
  from_block: number;
  to_block: number;
}

/** Pure attribution rule — burn-origin/redemption-address counterpart to attributeEmission
 *  (burn attribution). See the .mjs module doc comment for the full rationale. */
export declare function attributeBurnOrigin(groups: BurnOriginGroup[] | undefined): AttributionResult | null;

export interface TransferGroup {
  token_id: number;
  from_addr: string;
  to_addr: string;
  cnt: number;
}

export interface EventTotals {
  total_events: number;
  transfer_events: number;
}

export interface TransferProjection {
  reclassified: number;
  transferAfter: number;
  share: number;
}

/** Pure projection — see the .mjs module doc comment for the full rationale. */
export declare function projectTransferShareAfterBackfill(
  totals: EventTotals,
  transferGroups: TransferGroup[],
  attributionsByTokenId: Map<number, { address: string; addresses?: string[] }>
): TransferProjection;

export interface MintStatsRow {
  token_id: number;
  address: string;
  to_addr: string;
  cnt: number;
  from_block: number;
  to_block: number;
}

export interface BurnStatsRow {
  token_id: number;
  address: string;
  from_addr: string;
  cnt: number;
  from_block: number;
  to_block: number;
}

export interface AttributeEmissionData {
  mintStats: MintStatsRow[];
  totals: EventTotals;
  transferGroups: TransferGroup[];
  burnStats: BurnStatsRow[];
}

export interface ExistingTreasuryEntry {
  treasury_addresses: string[];
  redemption_addresses?: string[];
  emission_mechanism: string;
  evidence: string;
}

export interface EmissionAttribution extends AttributionResult {
  tokenAddress: string;
}

export interface BurnAttribution extends AttributionResult {
  tokenAddress: string;
  isNewEntry: boolean;
}

export interface AttributionCounts {
  mintGroups: number;
  skippedExisting: number;
  belowThreshold: number;
  burnGroups: number;
  burnAlreadyKnown: number;
  burnBelowThreshold: number;
}

export interface ComputeAttributionsResult {
  attributionsByTokenId: Map<number, EmissionAttribution>;
  burnAttributionsByTokenId: Map<number, BurnAttribution>;
  projection: TransferProjection;
  emissionGatePassed: boolean;
  counts: AttributionCounts;
}

/** Pure computation core — see the .mjs module doc comment (on
 *  computeAttributions itself) for the full rationale. */
export declare function computeAttributions(
  data: AttributeEmissionData,
  existingTreasuries: Record<string, ExistingTreasuryEntry>
): ComputeAttributionsResult;
