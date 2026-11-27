import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

interface SourceToken {
  ticker: string;
  address: string;
  decimals: number;
  emission_mechanism: string;
  treasury_addresses: string[];
  // Optional for back-compat with any not-yet-migrated source entry —
  // defaults to [] at the mapping site below, same convention as build.ts's buildRecords.
  redemption_addresses?: string[];
}

export interface RegistryEntry {
  address: string;
  ticker: string;
  decimals: number;
  emission: string;
  treasuries: readonly string[];
  redemptions: readonly string[];
}

const ZERO_ADDR = '0x0000000000000000000000000000000000000000';

/**
 * REPLACES the old assertion, which was effectively dead — `if (['ADBE','AVGO','QCOM'].includes(...)) { check emission
 * === 'treasury' && treasuries.includes(theOneKnownAddress) }` only ever validated 3 of the
 * (now 170+) treasury-emission entries by hardcoded TICKER NAME, so every address the
 * attribution scripts (attribute-emission.mjs) have since attributed to the other ~167+ tokens
 * generated into registry.gen.ts with ZERO structural validation at all.
 *
 * A REAL structural guard, run over EVERY entry (not 3 named ones): any address an entry claims
 * as a treasury (emission) or redemption address must be (a) not the zero address, (b) not the
 * token's OWN address (a token can't be its own treasury/redeemer — this would only ever indicate
 * a data bug, e.g. a mis-copied address during attribution), and (c) a member of a KNOWN, vetted
 * set — an address this codebase has not seen and confirmed before fails generation loudly rather
 * than landing silently in the compiled registry. The known sets below are exactly the two
 * addresses this registry has ever actually observed (`0xcfaece21...` — the shared platform
 * emission/treasury address across every currently-attributed token; `0xa8553db0...` — the
 * dedicated burner/redemption address) — extending either set is a deliberate, reviewed edit here,
 * never inferred from data at generation time.
 *
 * SECOND purpose of these same two sets:
 * `generateRegistry` below also EMITS these into `registry.gen.ts` itself (as
 * `PLATFORM_TREASURY_ADDRESSES`/`PLATFORM_REDEMPTION_ADDRESSES`, plain arrays — a `Set` doesn't
 * serialize into a TS literal the way `REGISTRY`'s JSON.stringify does) for RUNTIME consumption —
 * `ingest.ts`'s `classify()` and `detect-rules.ts`'s R2 both consult them for EVERY token now,
 * regardless of that token's own per-token attribution. The motivating failure: R2 was silent on the
 * 78 tokens with a per-token-attributed redemption address (0 signalings) but produced 67
 * needs_review over 3.5h on 9 tokens where the SAME shared redemption address hadn't yet crossed
 * this codebase's own ≥95%/≥10-mints per-token attribution threshold — the address was already
 * KNOWN and VETTED (it has to be, to pass `validateAddressSet` above), just not yet individually
 * proven for those specific 9 tokens. Per-token `treasuries`/`redemptions` (each `RegistryEntry`,
 * unchanged by this addition) remain exactly what they were: evidence for display, and the
 * `unknown` list — attribution is still a REAL, tracked fact about a token, just no longer a
 * PREREQUISITE for classify()/R2 to recognize a platform-wide address doing what it always does.
 */
// The second address took over the mints from block 92178167 (2026-10): an EIP-1167 clone of the
// same implementation as the first, minted to by the same operator. See registry/sources/treasuries.json.
// The third is Robinhood's mint/burn contract: the role registry's DEFAULT_ADMIN_ROLE holder
// 0xd6f8…b66d granted it MINTER_ROLE (block 111198217) and BURNER_ROLE (block 111198347) on
// 2026-11-10; from block 117033203 (2026-11-18) it mints to itself and burns from itself (SGOV, NVDA).
// It is platform-wide (no token's own `treasuries`), so adding it changes no token's address set.
// The fourth is the SGOV replicator contract (an ERC-1967 proxy): the same admin granted it MINTER_ROLE
// (block 95361240) and BURNER_ROLE (block 95363462) on 2026-10-22; it has minted SGOV to itself and burned
// it from itself (10-30, 11-02, 11-23). Platform-wide for the same reason as the third.
export const KNOWN_TREASURY_ADDRESSES = new Set([
  '0xcfaece2151502da2a21d47234ae1f08618a60a94',
  '0xc5844fc781aefad2f2d9f8a8f0459eac8d50e616',
  '0x23e56dfe325da9de90f6e2b1e6f3f5cff76e34c8',
  '0x13643b89b19245201b29d556edde5cf18f749c08',
]);
export const KNOWN_REDEMPTION_ADDRESSES = new Set(['0xa8553db0049fc6843c0d00d0efc08d31848e3c74']);

function validateAddressSet(
  ticker: string,
  tokenAddress: string,
  addresses: readonly string[],
  role: 'treasury' | 'redemption',
  knownSet: ReadonlySet<string>
): void {
  for (const addr of addresses) {
    if (addr === ZERO_ADDR) {
      throw new Error(`${ticker}: ${role} address is the zero address`);
    }
    if (addr === tokenAddress) {
      throw new Error(`${ticker}: ${role} address equals the token's own address (${addr})`);
    }
    if (!knownSet.has(addr)) {
      throw new Error(
        `${ticker}: ${role} address ${addr} is not in the known ${role} set — vet it and add it to ` +
          `${role === 'treasury' ? 'KNOWN_TREASURY_ADDRESSES' : 'KNOWN_REDEMPTION_ADDRESSES'} (gen-registry.ts) before regenerating`
      );
    }
  }
}

/**
 * The registry is no longer a fixed 192-token catalog — manual onboarding
 * (registry/scripts/onboard-tokens.ts) and, going forward, automatic discovery (collector's
 * /__ingest relay) both grow it over time. `MIN_KNOWN_ENTRIES` is a FLOOR, not an exact count: the
 * original 192-token catalog this project started from, verified once and never expected to
 * shrink (a registry with FEWER entries than that would mean something got lost/truncated, which
 * is exactly the kind of regression this guard exists to catch) — new entries only ever push the
 * count up. Bumping this constant is a deliberate, reviewed edit (e.g. once the 192-token catalog
 * itself is confirmed to have grown by some other means), never inferred from the current run.
 */
const MIN_KNOWN_ENTRIES = 192;

/**
 * Structural guard over the WHOLE registry, replacing the old 3-ticker-hardcoded assertion.
 * Exported (and kept side-effect-free — no fs/process access) so it's directly unit-testable
 * without needing a real robinhood-chain.json on disk or a real registry.gen.ts write.
 */
export function validateRegistry(registry: readonly RegistryEntry[]): void {
  if (registry.length < MIN_KNOWN_ENTRIES) {
    throw new Error(`Expected at least ${MIN_KNOWN_ENTRIES} entries (the known catalog floor), got ${registry.length}`);
  }
  const seenAddresses = new Set<string>();
  for (const entry of registry) {
    if (seenAddresses.has(entry.address)) {
      throw new Error(`duplicate address in registry: ${entry.address} (ticker ${entry.ticker})`);
    }
    seenAddresses.add(entry.address);

    if (entry.emission === 'treasury' && entry.treasuries.length === 0) {
      throw new Error(`${entry.ticker}: emission='treasury' but treasuries is empty`);
    }
    validateAddressSet(entry.ticker, entry.address, entry.treasuries, 'treasury', KNOWN_TREASURY_ADDRESSES);
    validateAddressSet(entry.ticker, entry.address, entry.redemptions, 'redemption', KNOWN_REDEMPTION_ADDRESSES);
  }
}

async function generateRegistry() {
  // Read the source JSON
  const currentDir = path.dirname(new URL(import.meta.url).pathname);
  const collectorDir = path.resolve(currentDir, '..');
  const sourceFile = path.resolve(collectorDir, '../registry/data/robinhood-chain.json');

  const rawData = fs.readFileSync(sourceFile, 'utf-8');
  const sourceTokens: SourceToken[] = JSON.parse(rawData);

  // Map to registry entries with lowercase addresses
  const registry: RegistryEntry[] = sourceTokens.map(token => ({
    address: token.address.toLowerCase(),
    ticker: token.ticker,
    decimals: token.decimals,
    emission: token.emission_mechanism,
    treasuries: token.treasury_addresses.map((addr: string) => addr.toLowerCase()),
    redemptions: (token.redemption_addresses ?? []).map((addr: string) => addr.toLowerCase()),
  }));

  // Structural guard — see validateRegistry's own doc comment for why this
  // replaces the old 3-ticker-hardcoded assertion.
  validateRegistry(registry);

  // Generate TypeScript file
  const outputPath = path.resolve(collectorDir, './src/registry.gen.ts');

  const registryJson = JSON.stringify(registry, null, 2);

  const content = `// GENERATED — do not edit; npm run gen

export interface RegistryEntry {
  address: string;
  ticker: string;
  decimals: number;
  emission: string;
  treasuries: readonly string[];
  redemptions: readonly string[];
}

export const REGISTRY: readonly RegistryEntry[] = ${registryJson} as const;

// The same KNOWN_TREASURY_ADDRESSES/
// KNOWN_REDEMPTION_ADDRESSES gen-registry.ts already validates every per-token entry's addresses
// against (see that file's own doc comment) — emitted here as plain arrays for runtime
// consumption. ingest.ts's classify() and detect-rules.ts's R2 both check these for EVERY token,
// on top of (never instead of) that token's own per-entry treasuries/redemptions above.
export const PLATFORM_TREASURY_ADDRESSES: readonly string[] = ${JSON.stringify(Array.from(KNOWN_TREASURY_ADDRESSES))} as const;
export const PLATFORM_REDEMPTION_ADDRESSES: readonly string[] = ${JSON.stringify(Array.from(KNOWN_REDEMPTION_ADDRESSES))} as const;

export async function seedTokens(db: any): Promise<Map<string, number>> {
  const batch = [];

  for (const entry of REGISTRY) {
    const treasuriesJson = JSON.stringify(entry.treasuries);
    const redemptionsJson = JSON.stringify(entry.redemptions);

    batch.push(
      db.prepare(\`
        INSERT INTO tokens (address, ticker, decimals, emission_mechanism, treasury_addresses, redemption_addresses)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(address) DO UPDATE SET
          ticker = excluded.ticker,
          decimals = excluded.decimals,
          emission_mechanism = excluded.emission_mechanism,
          treasury_addresses = excluded.treasury_addresses,
          redemption_addresses = excluded.redemption_addresses
      \`).bind(
        entry.address,
        entry.ticker,
        entry.decimals,
        entry.emission,
        treasuriesJson,
        redemptionsJson
      )
    );
  }

  // Execute all inserts in a single batch
  await db.batch(batch);

  // Query back to build the Map with correct tokenIds
  const results = await db.prepare(
    'SELECT id, address FROM tokens ORDER BY address'
  ).all() as any;

  const tokenMap = new Map<string, number>();
  if (results.results) {
    for (const row of results.results) {
      tokenMap.set(row.address.toLowerCase(), row.id);
    }
  }

  return tokenMap;
}
`;

  fs.writeFileSync(outputPath, content, 'utf-8');
  console.log(`Generated registry at ${outputPath}`);
  console.log(`Registry contains ${registry.length} entries`);
}

// Only run when executed directly (`tsx scripts/gen-registry.ts`) — not when imported for its
// pure exports (validateRegistry, RegistryEntry) by tests, mirroring the same-directory
// attribute-emission.mjs / migrate-redemption-split.mjs convention.
if (path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1] ?? '')) {
  generateRegistry().catch(err => {
    console.error('Error generating registry:', err);
    process.exit(1);
  });
}
