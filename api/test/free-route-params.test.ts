import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env as rawEnv } from 'cloudflare:test';
import { getAddress } from 'viem';
import app from '../src/index.js';
import { __resetGuardianForTest } from '../src/guardian.js';
import { isCanonicalTokenParam } from '../src/paid-routes.js';
import { REGISTRY, IMPOSTORS } from '../src/registry.gen.js';
import { budgetDb, applySchema } from './helpers/d1-budget.js';

// The free token routes resolved a trimmed param, so `ADBE%0A`, `%0DADBE` and the like each got a
// Cache API key of their own and reached D1. A non-canonical param is now a 404 before any D1 read,
// the same rule the paid routes apply (paid-routes.ts isCanonicalTokenParam).

// Hundreds of requests from one key: the per-IP limiter is not what this file tests.
const env = { ...rawEnv, PUBLIC_LIMITER: undefined };

const ADBE_ADDRESS = '0x232b8ed6377be97813853b0ac104c4cda8378d1b';
const TERMINATORS = ['%0A', '%0D', '%E2%80%A8', '%E2%80%A9', '%20', '%09'];
const IDS = ['ADBE', 'adbe', ADBE_ADDRESS];

const ROUTES: Array<{ name: string; path: (p: string) => string; html: boolean }> = [
  { name: '/t/:param', path: (p) => `/t/${p}`, html: true },
  { name: '/t/:param/series.csv', path: (p) => `/t/${p}/series.csv`, html: false },
  { name: '/t/:param/verify.sh', path: (p) => `/t/${p}/verify.sh`, html: false },
  { name: '/v1/series/:param', path: (p) => `/v1/series/${p}`, html: false },
];

async function seedAdbe(db: D1Database): Promise<void> {
  await db
    .prepare("INSERT INTO tokens (id, address, ticker, decimals, emission_mechanism, treasury_addresses) VALUES (1, ?, 'ADBE', 18, 'treasury', '[]')")
    .bind(ADBE_ADDRESS)
    .run();
}

describe('free token routes refuse a non-canonical param before any D1 read', () => {
  beforeEach(async () => {
    __resetGuardianForTest();
    await applySchema(env.DB);
    await seedAdbe(env.DB);
  });
  afterEach(() => __resetGuardianForTest());

  for (const route of ROUTES) {
    it(`${route.name}: every encoded-terminator variant is a 404 with zero D1 statements`, async () => {
      const failures: string[] = [];
      for (const t of TERMINATORS) {
        for (const id of IDS) {
          for (const p of [`${id}${t}`, `${t}${id}`]) {
            const path = route.path(p);
            const { proxy, counts } = budgetDb(env.DB);
            const res = await app.fetch(new Request(`https://x${path}`), { ...env, DB: proxy });
            const body = await res.text();
            const type = res.headers.get('Content-Type') ?? '';
            const shapeOk = route.html ? type.startsWith('text/html') && body.includes('Token not found') : !type.startsWith('text/html');
            if (res.status !== 404 || counts.statements !== 0 || !shapeOk) {
              failures.push(`${res.status} statements=${counts.statements} ${type} ${path}`);
            }
          }
        }
      }
      expect(failures).toEqual([]);
    });
  }

  it('real tickers in any case and addresses in any case still resolve on every route', async () => {
    const checksummed = getAddress(ADBE_ADDRESS);
    for (const route of ROUTES) {
      for (const id of ['ADBE', 'adbe', 'AdBe', ADBE_ADDRESS, checksummed, ADBE_ADDRESS.toUpperCase().replace('0X', '0x')]) {
        const res = await app.fetch(new Request(`https://x${route.path(id)}`), env);
        // verify.sh answers 404 "not measured yet" for a token with no summary; the others are 200.
        if (route.name.endsWith('verify.sh')) {
          expect(res.status, `${route.name} ${id}`).toBe(404);
          expect(await res.text()).toContain('ADBE is not measured yet');
        } else {
          expect(res.status, `${route.name} ${id}`).toBe(200);
        }
      }
    }
  });

  it('every registry ticker (any case), every token address and every impostor address is canonical', () => {
    for (const e of REGISTRY) {
      expect(isCanonicalTokenParam(e.ticker), e.ticker).toBe(true);
      expect(isCanonicalTokenParam(e.ticker.toLowerCase()), e.ticker).toBe(true);
      expect(isCanonicalTokenParam(e.address), e.address).toBe(true);
      expect(isCanonicalTokenParam(getAddress(e.address)), e.address).toBe(true);
    }
    for (const i of IMPOSTORS) expect(isCanonicalTokenParam(i.address), i.address).toBe(true);
  });
});
