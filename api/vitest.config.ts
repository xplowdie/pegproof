import { cloudflareTest } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';
import { loadLocalIdentityNeedles } from '../scripts/hygiene-needles.js';
import { throwawayCdpKey } from './test/helpers/cdp-key.js';

/** A throwaway CDP API key for the test pool, generated per run and never stored (the same
 * generator the tests use): the paid routes refuse to run without one (x402-gate.ts), and the
 * mocked facilitator (test/helpers/x402.ts) never checks it. */
const cdpKey = await throwawayCdpKey();

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        d1Databases: ['DB'],
        // PUBLIC_ENABLED is '1' in wrangler.jsonc too (the site is live); set here as well so the
        // route tests never depend on that value: they exercise the enabled behaviour, and the
        // kill-switch tests set '0' explicitly on the request they care about.
        bindings: {
          PUBLIC_ENABLED: '1',
          // B20_PUBLIC and MULTIPLIER_PILL are "1" in wrangler.jsonc since the launch; pinned off here so the
          // tests never depend on the deployed values: the "on" tests (b20-switch, b20-read, mult-read,
          // the pills) set the switch and a seeded database explicitly on the env they pass.
          B20_PUBLIC: '0',
          // PAYMENTS is "0" in wrangler.jsonc (everything free); pinned on here so the x402 suite keeps
          // exercising the dormant gate. test/free-mode.test.ts sets '0' on the env it passes.
          PAYMENTS: '1',
          MULTIPLIER_PILL: '0',
          // SOLANA_PUBLIC is off until the public reader is pushed; the Solana tests set it on the env they pass.
          SOLANA_PUBLIC: '0',
          ...cdpKey,
          // Identity needles for test/hygiene.test.ts, read on the Node side because workerd has no
          // filesystem. A test-only binding: wrangler.jsonc never declares it, so it is never deployed.
          // `null` when the file is absent (a fresh clone): the test then skips its identity part.
          HYGIENE_NEEDLES: JSON.stringify(loadLocalIdentityNeedles(new URL('..', import.meta.url).pathname)),
        },
      },
    }),
  ],
  test: {
    globals: true,
    globalSetup: ['./test/global-setup.ts'],
    // Mocks the x402 facilitator at the fetch() boundary and disables real network (test/helpers/x402.ts).
    // Per-test storage isolation, as the Vitest 3 pool gave it (test/setup-isolate.ts).
    setupFiles: ['./test/setup-isolate.ts', './test/setup-x402.ts'],
    // Pre-bundled for the test pool, which cannot load these packages as published: ajv
    // (under @x402/extensions) requires a JSON file, and axios (under @coinbase/x402's CDP auth)
    // default-imports a CommonJS module. @x402/extensions also imports `domainToASCII` from "url":
    // workerd's node:url has it, and wrangler's production bundle uses that one, but the pool answers
    // "url" with a minimal shim of its own, so the tests get test/shims/url.ts instead.
    deps: {
      optimizer: {
        ssr: {
          enabled: true,
          include: ['@x402/extensions/bazaar', '@coinbase/x402'],
          // Vite 8 pre-bundles with rolldown, so the shim is a rolldown (rollup-shaped) plugin.
          rolldownOptions: {
            plugins: [
              {
                name: 'x402-extensions-url-shim',
                resolveId(source: string) {
                  return source === 'url' ? new URL('./test/shims/url.ts', import.meta.url).pathname : null;
                },
              },
            ],
          },
        },
      },
    },
    // Every test file gets its own workerd at once, so each test runs several times slower than in
    // isolation; the default 5 s / 10 s limits are too tight for that.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
