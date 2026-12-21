/** Shared shapes of the Solana reader. Pure: no I/O, imported by the Worker, the CLI and the api. */

export type Issuer = 'xstocks' | 'ondo';

/** One mint on an issuer's published list (src/lists.gen.ts). */
export interface ListedMint {
  issuer: Issuer;
  symbol: string;
  mint: string;
}

/** An account as getAccountInfo / getMultipleAccounts return it with jsonParsed encoding. */
export interface RawAccount {
  owner: string;
  lamports?: number;
  executable?: boolean;
  data: { program?: string; parsed?: { type?: string; info?: Record<string, any> } } | [string, string];
}

/** One getSignaturesForAddress entry. */
export interface SigInfo {
  signature: string;
  slot: number;
  blockTime: number | null;
  err: unknown;
}

/** An instruction in a jsonParsed transaction: parsed when the RPC knows the program. */
export interface RawInstruction {
  programId: string;
  program?: string;
  parsed?: { type: string; info?: Record<string, any> } | string;
  accounts?: string[];
  data?: string;
  stackHeight?: number | null;
}

/** getTransaction with jsonParsed encoding (the fields the reader uses). */
export interface RawTx {
  slot: number;
  blockTime: number | null;
  meta: {
    err: unknown;
    innerInstructions?: { index: number; instructions: RawInstruction[] }[] | null;
    preTokenBalances?: { accountIndex: number; mint: string; owner?: string; programId?: string }[] | null;
    postTokenBalances?: { accountIndex: number; mint: string; owner?: string; programId?: string }[] | null;
    logMessages?: string[] | null;
  } | null;
  transaction: {
    signatures: string[];
    message: { accountKeys: { pubkey: string; signer: boolean; writable?: boolean }[]; instructions: RawInstruction[] };
  };
}

/** What a mint lets its keys do, read from its account. Amounts are raw integer strings. */
export interface MintPowers {
  mint: string;
  /** 'unparsed': an account of a token program that did not come back as a parsed mint (a token
   * account, or data not in jsonParsed form): nothing can be said about its powers from this read. */
  program: 'token-2022' | 'spl-token' | 'other' | 'missing' | 'unparsed';
  decimals: number | null;
  supply: string | null;
  mint_authority: string | null;
  freeze_authority: string | null;
  permanent_delegate: string | null;
  pause_authority: string | null;
  paused: boolean | null;
  multiplier_authority: string | null;
  multiplier: string | null;
  new_multiplier: string | null;
  /** Unix seconds. */
  new_multiplier_at: number | null;
  transfer_hook_authority: string | null;
  transfer_hook_program: string | null;
  metadata_update_authority: string | null;
  /** Who can change where wallets read the name and symbol, and where that is now. */
  metadata_pointer_authority: string | null;
  metadata_pointer_address: string | null;
  name: string | null;
  symbol: string | null;
  default_state: string | null;
  confidential_authority: string | null;
  /** The key that can decrypt confidential transfer amounts, if one is set. */
  confidential_auditor: string | null;
  confidential_auto_approve: boolean | null;
}

/** The fields whose change is a change of who can do what (supply and multiplier values are not). */
export const POWER_FIELDS = [
  'program',
  'mint_authority',
  'freeze_authority',
  'permanent_delegate',
  'pause_authority',
  'paused',
  'multiplier_authority',
  'transfer_hook_authority',
  'transfer_hook_program',
  'metadata_update_authority',
  'metadata_pointer_authority',
  'metadata_pointer_address',
  'default_state',
  'confidential_authority',
  'confidential_auditor',
  'confidential_auto_approve',
] as const satisfies readonly (keyof MintPowers)[];

/** The fields of a scheduled multiplier: a change is a 'multiplier' change, not a 'power' one. */
export const MULTIPLIER_FIELDS = ['multiplier', 'new_multiplier', 'new_multiplier_at'] as const satisfies readonly (keyof MintPowers)[];
/** What moves all the time on its own: compared between providers only when it did not just move. */
export const MOVING_FIELDS = [...MULTIPLIER_FIELDS, 'supply'] as const satisfies readonly (keyof MintPowers)[];

export const asText = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

/** A Solana address: base58, 32 to 44 characters. */
export const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export type Power = 'mint' | 'freeze' | 'pause' | 'delegate' | 'multiplier' | 'transfer_hook' | 'metadata';

/** Where each power is set in a mint, in the order the site lists them. */
export const POWER_FIELD: Record<Power, keyof MintPowers> = {
  mint: 'mint_authority',
  freeze: 'freeze_authority',
  pause: 'pause_authority',
  delegate: 'permanent_delegate',
  multiplier: 'multiplier_authority',
  transfer_hook: 'transfer_hook_authority',
  metadata: 'metadata_update_authority',
};

/** The powers whose keys are watched every minute; the multiplier key signs ~1,250 transactions a day
 * and its effect is read from the mints instead. */
export const WATCHED_POWERS = ['mint', 'freeze', 'pause', 'delegate'] as const satisfies readonly Power[];

/** setAuthority's authorityType for each watched power. */
export const AUTHORITY_TYPE_POWER: Readonly<Record<string, Power>> = { mintTokens: 'mint', freezeAccount: 'freeze', pause: 'pause', permanentDelegate: 'delegate' };

export const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const SPL_TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

/** What a watched key did, named by the instruction (not by which power the program checked). */
export type UseKind =
  | 'mint'
  | 'burn'
  | 'burn_from_other'
  | 'transfer'
  | 'transfer_from_other'
  | 'freeze'
  | 'thaw'
  | 'pause'
  | 'resume'
  | 'set_authority'
  | 'multiplier_update'
  | 'create_mint'
  | 'other';

export interface KeyUse {
  signature: string;
  slot: number;
  /** Unix seconds. */
  block_time: number | null;
  key: string;
  kind: UseKind;
  mint: string | null;
  /** Whether the mint is on the issuers' lists the reader was given. */
  listed: boolean;
  /** Raw integer string. */
  amount: string | null;
  /** The token account taken from (transfer, burn) or acted on (freeze, thaw). */
  from: string | null;
  /** That account's owner, from the transaction's token balances. */
  from_owner: string | null;
  to: string | null;
  /** set_authority: the key that received the power. */
  new_authority: string | null;
  detail: string | null;
  /** How the key acted: 'direct' (it signed), 'squads' (inside Squads v4), 'spl-multisig', or 'program:<id>'. */
  via: string;
  failed: boolean;
}

export const SQUADS_V4 = 'SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf';
