/**
 * What a watched key did in one transaction. A use is a Token-2022 instruction, outer or inner, that
 * names the key in an authority field: the token program only runs it when that authority approved,
 * whether the key signed itself, acted through a Squads multisig, or is a program-derived address
 * signing through its program (those never appear as top-level signers). `initialize*` instructions
 * name keys without using them; a new mint they create off the list is reported as `create_mint`.
 * Kinds say what happened, not which power was checked: a burn from another owner's account may be a
 * permanent delegate or an approved delegate, and the instruction does not say which. Pure.
 */
import { SQUADS_V4, TOKEN_2022, type KeyUse, type RawInstruction, type RawTx, type UseKind } from './types.js';

const AUTHORITY_FIELDS = ['mintAuthority', 'freezeAuthority', 'authority', 'multisigAuthority', 'multisigMintAuthority', 'multisigFreezeAuthority'] as const;
const MULTISIG_FIELDS = new Set(['multisigAuthority', 'multisigMintAuthority', 'multisigFreezeAuthority']);

type Parsed = { type: string; info: Record<string, any> };

interface Located {
  /** The Token-2022 instruction, parsed; null for any other program's. */
  p: Parsed | null;
  /** The top-level instruction this one is, or runs under. */
  outer: RawInstruction;
}

const parsedOf = (ins: RawInstruction): Parsed | null =>
  ins.programId === TOKEN_2022 && typeof ins.parsed === 'object' && ins.parsed ? { type: ins.parsed.type, info: ins.parsed.info ?? {} } : null;

function located(tx: RawTx): Located[] {
  const outer = tx.transaction.message.instructions;
  const out: Located[] = outer.map((ins) => ({ p: parsedOf(ins), outer: ins }));
  for (const group of tx.meta?.innerInstructions ?? []) for (const ins of group.instructions) out.push({ p: parsedOf(ins), outer: outer[group.index] });
  return out;
}

const amountOf = (info: Record<string, any>): string | null => {
  const a = info.amount ?? info.tokenAmount?.amount;
  return typeof a === 'string' ? a : typeof a === 'number' ? String(a) : null;
};

export function classifyTx(tx: RawTx, signature: string, key: string, listed: ReadonlySet<string>): KeyUse[] {
  const keys = tx.transaction.message.accountKeys;
  const signed = keys.some((k) => k.pubkey === key && k.signer);
  const owners = new Map<string, { owner: string | null; mint: string }>();
  for (const b of tx.meta?.preTokenBalances ?? []) owners.set(keys[b.accountIndex]?.pubkey ?? '', { owner: b.owner ?? null, mint: b.mint });
  for (const b of tx.meta?.postTokenBalances ?? []) if (!owners.has(keys[b.accountIndex]?.pubkey ?? '')) owners.set(keys[b.accountIndex]?.pubkey ?? '', { owner: b.owner ?? null, mint: b.mint });
  const failed = tx.meta?.err != null;
  const all = located(tx);
  const base = { signature, slot: tx.slot, block_time: tx.blockTime ?? null, key, failed };
  const uses: KeyUse[] = [];

  // New mints off the list that name this key as mint or freeze authority or as permanent delegate.
  const delegated = new Set(all.map((l) => l.p).filter((p): p is Parsed => !!p && p.type === 'initializePermanentDelegate' && p.info.delegate === key).map((p) => String(p.info.mint)));
  const symbolOf = new Map(all.map((l) => l.p).filter((p): p is Parsed => !!p && p.type === 'initializeTokenMetadata').map((p) => [String(p.info.mint), typeof p.info.symbol === 'string' ? p.info.symbol : null]));
  const created = new Set<string>();
  for (const l of all) {
    const p = l.p;
    if (!p || (p.type !== 'initializeMint' && p.type !== 'initializeMint2')) continue;
    const mint = String(p.info.mint);
    if (listed.has(mint) || created.has(mint)) continue;
    if (p.info.mintAuthority === key || p.info.freezeAuthority === key || delegated.has(mint)) {
      created.add(mint);
      // Anyone can create a mint naming these keys: `from` is who paid for the creating transaction.
      uses.push({ ...base, kind: 'create_mint', mint, listed: false, amount: null, from: keys[0]?.pubkey ?? null, from_owner: null, to: null, new_authority: null, detail: symbolOf.get(mint) ?? null, via: viaOf(l, signed, null) });
    }
  }

  for (const l of all) {
    const p = l.p;
    if (!p || p.type.startsWith('initialize')) continue;
    const field = AUTHORITY_FIELDS.find((f) => p.info[f] === key);
    if (!field) continue;
    const info = p.info;
    let kind: UseKind;
    let from: string | null = null;
    let to: string | null = null;
    let detail: string | null = null;
    let mint: string | null = typeof info.mint === 'string' ? info.mint : null;
    switch (p.type) {
      case 'mintTo':
      case 'mintToChecked':
        kind = 'mint';
        to = info.account ?? null;
        break;
      case 'burn':
      case 'burnChecked':
      case 'transfer':
      case 'transferChecked': {
        const isBurn = p.type.startsWith('burn');
        from = (isBurn ? info.account : info.source) ?? null;
        to = isBurn ? null : (info.destination ?? null);
        const src = from ? owners.get(from) : undefined;
        mint = mint ?? src?.mint ?? null;
        const own = src?.owner === key;
        kind = isBurn ? (own ? 'burn' : 'burn_from_other') : own ? 'transfer' : 'transfer_from_other';
        break;
      }
      case 'freezeAccount':
      case 'thawAccount':
        kind = p.type === 'freezeAccount' ? 'freeze' : 'thaw';
        from = info.account ?? null;
        mint = mint ?? (from ? (owners.get(from)?.mint ?? null) : null);
        break;
      case 'pause':
      case 'resume':
        kind = p.type;
        break;
      case 'setAuthority':
        kind = 'set_authority';
        detail = typeof info.authorityType === 'string' ? info.authorityType : null;
        mint = mint ?? info.account ?? null;
        break;
      case 'updateMultiplier':
        kind = 'multiplier_update';
        detail = info.newMultiplier != null ? String(info.newMultiplier) : null;
        break;
      default:
        kind = 'other';
        detail = p.type;
    }
    uses.push({
      ...base,
      kind,
      mint,
      listed: mint !== null && listed.has(mint),
      amount: amountOf(info),
      from,
      from_owner: from ? (owners.get(from)?.owner ?? null) : null,
      to,
      new_authority: kind === 'set_authority' && typeof info.newAuthority === 'string' ? info.newAuthority : null,
      detail,
      via: viaOf(l, signed, field),
    });
  }
  return uses;
}

/** How the key acted: it signed the transaction, a Squads v4 instruction ran it, a native SPL multisig
 * held it, or the top-level program that called the token program acted for it. */
function viaOf(l: Located, signed: boolean, field: string | null): string {
  if (signed) return 'direct';
  if (l.outer.programId === SQUADS_V4) return 'squads';
  if (field && MULTISIG_FIELDS.has(field)) return 'spl-multisig';
  return `program:${l.outer.programId}`;
}
