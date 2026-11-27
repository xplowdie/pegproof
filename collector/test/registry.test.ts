import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:test';
// @ts-ignore - vitest pool-workers handles ?raw imports
import schema from '../schema.sql?raw';
import { REGISTRY, seedTokens } from '../src/registry.gen.js';

describe('registry', () => {
  beforeAll(async () => {
    // Split schema by statement boundaries, filtering out empty statements
    // Each statement ends with semicolon
    const statements = (schema as string)
      .split(';')
      .map((s: string) => s.trim())
      .filter((s: string) => s.length > 0)
      .map((s: string) => s.replace(/\s+/g, ' ')); // Normalize whitespace (newlines to spaces)

    // Apply each statement individually
    for (const stmt of statements) {
      await env.DB.exec(stmt);
    }
  });

  it('should export at least the known-catalog floor of registry entries (the registry grows via onboarding/discovery, never hardcode an exact count)', async () => {
    expect(REGISTRY.length).toBeGreaterThanOrEqual(192);
  });

  it('should have lowercase addresses in registry', async () => {
    for (const entry of REGISTRY) {
      expect(entry.address).toBe(entry.address.toLowerCase());
    }
  });

  it('should have three treasury tokens (ADBE, AVGO, QCOM) with treasury emission and shared treasury address', async () => {
    const treasuryTokens = REGISTRY.filter((e: any) => ['ADBE', 'AVGO', 'QCOM'].includes(e.ticker));
    expect(treasuryTokens.length).toBe(3);

    for (const token of treasuryTokens) {
      expect(token.emission).toBe('treasury');
      expect(token.treasuries).toContain('0xcfaece2151502da2a21d47234ae1f08618a60a94');
    }
  });

  it("ANT's observed emission addresses are Robinhood's two treasury addresses (attribution of 2026-11-20: 10 of 10 mints)", async () => {
    const ant = REGISTRY.find((e) => e.address === '0xbbb6c29bcc3a1028a2b54310df73f4f7a3bcb373');
    expect(ant?.ticker).toBe('ANT');
    expect(ant?.emission).toBe('treasury');
    expect([...(ant?.treasuries ?? [])].sort()).toEqual([
      '0xc5844fc781aefad2f2d9f8a8f0459eac8d50e616',
      '0xcfaece2151502da2a21d47234ae1f08618a60a94',
    ]);
    // Redemption since the burn-origin attribution of 2026-11-23 (2,655 of 2,655 burns from the platform burner).
    expect(ant?.redemptions).toEqual(['0xa8553db0049fc6843c0d00d0efc08d31848e3c74']);
  });

  it('the burn-origin attribution of 2026-11-23 gives 13 more tokens the platform burner as their redemption address (174 of 205)', () => {
    const burner = '0xa8553db0049fc6843c0d00d0efc08d31848e3c74';
    expect(REGISTRY.filter((e) => e.redemptions.includes(burner))).toHaveLength(174);
  });

  it('every entry carries a redemptions array, disjoint from treasuries', async () => {
    for (const entry of REGISTRY) {
      expect(Array.isArray(entry.redemptions)).toBe(true);
      for (const r of entry.redemptions) expect(entry.treasuries).not.toContain(r);
    }
    // ADBE is one of the 52 tokens migrated with an observed redemption address.
    const adbe = REGISTRY.find((e: any) => e.ticker === 'ADBE')!;
    expect(adbe.redemptions).toContain('0xa8553db0049fc6843c0d00d0efc08d31848e3c74');
  });

  it('seedTokens should upsert all tokens and return Map<addressLowercase, tokenId>', async () => {
    const tokenMap = await seedTokens(env.DB);

    // Should return a Map
    expect(tokenMap).toBeInstanceOf(Map);

    // Should have exactly one entry per REGISTRY entry (not hardcoded — REGISTRY grows).
    expect(tokenMap.size).toBe(REGISTRY.length);

    // Keys should be lowercase addresses
    for (const key of tokenMap.keys()) {
      expect(key).toBe(key.toLowerCase());
    }

    // All values should be numbers (tokenIds)
    for (const value of tokenMap.values()) {
      expect(typeof value).toBe('number');
    }

    // Verify that tokens were actually inserted into the database
    const count = await env.DB.prepare('SELECT COUNT(*) as cnt FROM tokens').first() as any;
    expect(count?.cnt).toBe(REGISTRY.length);

    // Verify a specific treasury token (ADBE)
    const adbeEntry = REGISTRY.find((e: any) => e.ticker === 'ADBE');
    expect(adbeEntry).toBeDefined();
    if (adbeEntry) {
      const tokenId = tokenMap.get(adbeEntry.address);
      expect(tokenId).toBeDefined();

      const dbToken = await env.DB.prepare(
        'SELECT * FROM tokens WHERE id = ?1'
      ).bind(tokenId).first() as any;

      expect(dbToken).toBeDefined();
      if (dbToken) {
        expect(dbToken.address).toBe(adbeEntry.address);
        expect(dbToken.ticker).toBe('ADBE');
        expect(dbToken.emission_mechanism).toBe('treasury');
        // treasury_addresses is stored as JSON string
        const treasuries = JSON.parse(dbToken.treasury_addresses);
        expect(treasuries).toContain('0xcfaece2151502da2a21d47234ae1f08618a60a94');
        // redemption_addresses is stored as JSON string too, and ADBE's is non-empty.
        const redemptions = JSON.parse(dbToken.redemption_addresses);
        expect(redemptions).toContain('0xa8553db0049fc6843c0d00d0efc08d31848e3c74');
      }
    }
  });
});
