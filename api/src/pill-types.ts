/** The five pills, the same for every issuer, and the issuers the comparison shows. */
export type PillName = 'supply' | 'minters' | 'multiplier' | 'token_list' | 'issuer_actions';
export type IssuerId = 'robinhood' | 'coinbase' | 'ondo' | 'xstocks' | 'bstocks';

export const PILL_NAMES: readonly PillName[] = ['supply', 'minters', 'multiplier', 'token_list', 'issuer_actions'];
export const ISSUER_IDS: readonly IssuerId[] = ['robinhood', 'coinbase', 'ondo', 'xstocks', 'bstocks'];
