import { cloudflareTest } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        d1Databases: ['DB'],
      },
    }),
  ],
  test: {
    globals: true,
    globalSetup: ['./test/global-setup.ts'],
    // Per-test storage isolation, as the Vitest 3 pool gave it (see the file).
    setupFiles: ['./test/setup-isolate.ts'],
    // Every test file gets its own workerd at once, so each test runs several times slower than in
    // isolation; the default 5 s / 10 s limits are too tight for that.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
