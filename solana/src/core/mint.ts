/**
 * A mint's powers from its jsonParsed account: who can mint, freeze, pause, move any holder's tokens
 * (permanent delegate), set the multiplier, add a transfer hook, rename it or point its name elsewhere, plus
 * supply. Pure.
 */
import { POWER_FIELDS, SPL_TOKEN, TOKEN_2022, type MintPowers, type RawAccount } from './types.js';

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);

export function parseMint(mint: string, account: RawAccount | null): MintPowers {
  const tokenProgram = account?.owner === TOKEN_2022 ? 'token-2022' : account?.owner === SPL_TOKEN ? 'spl-token' : null;
  const parsedMint = !!account && !Array.isArray(account.data) && account.data.parsed?.type === 'mint';
  // A missing or unparsed account goes through the same reads with nothing in them: every field null.
  const program = !account ? 'missing' : !tokenProgram ? 'other' : parsedMint ? tokenProgram : 'unparsed';
  const info = (parsedMint && !Array.isArray(account!.data) && account!.data.parsed?.info) || {};
  const ext: Record<string, Record<string, unknown>> = {};
  for (const e of (info.extensions ?? []) as { extension: string; state?: Record<string, unknown> }[]) ext[e.extension] = e.state ?? {};
  const at = ext.scaledUiAmountConfig?.newMultiplierEffectiveTimestamp;
  return {
    mint,
    program,
    decimals: typeof info.decimals === 'number' ? info.decimals : null,
    supply: str(info.supply),
    mint_authority: str(info.mintAuthority),
    freeze_authority: str(info.freezeAuthority),
    permanent_delegate: str(ext.permanentDelegate?.delegate),
    pause_authority: str(ext.pausableConfig?.authority),
    paused: bool(ext.pausableConfig?.paused),
    multiplier_authority: str(ext.scaledUiAmountConfig?.authority),
    multiplier: str(ext.scaledUiAmountConfig?.multiplier),
    new_multiplier: str(ext.scaledUiAmountConfig?.newMultiplier),
    new_multiplier_at: typeof at === 'number' ? at : null,
    transfer_hook_authority: str(ext.transferHook?.authority),
    transfer_hook_program: str(ext.transferHook?.programId),
    metadata_update_authority: str(ext.tokenMetadata?.updateAuthority),
    metadata_pointer_authority: str(ext.metadataPointer?.authority),
    metadata_pointer_address: str(ext.metadataPointer?.metadataAddress),
    name: str(ext.tokenMetadata?.name),
    symbol: str(ext.tokenMetadata?.symbol),
    default_state: str(ext.defaultAccountState?.accountState),
    confidential_authority: str(ext.confidentialTransferMint?.authority),
    confidential_auditor: str(ext.confidentialTransferMint?.auditorElgamalPubkey),
    confidential_auto_approve: bool(ext.confidentialTransferMint?.autoApproveNewAccounts),
  };
}

/** The power fields in a fixed order: equal keys mean nobody gained or lost a power. */
export function powersKey(p: MintPowers): string {
  return JSON.stringify(POWER_FIELDS.map((f) => p[f]));
}

/** The multiplier wallets apply now: Token-2022 switches to `new_multiplier` at `new_multiplier_at`
 * without rewriting `multiplier`, so after that time the stored `multiplier` is the old value. */
export function effectiveMultiplier(p: MintPowers, nowSec: number): string | null {
  if (p.new_multiplier !== null && p.new_multiplier_at !== null && nowSec >= p.new_multiplier_at) return p.new_multiplier;
  return p.multiplier;
}
