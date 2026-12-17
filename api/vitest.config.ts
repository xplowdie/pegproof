import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';
import { loadLocalIdentityNeedles } from '../scripts/hygiene-needles.js';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        d1Databases: ['DB', 'B20_DB', 'SOL_DB'],
        bindings: {
          PUBLIC_ENABLED: '1',
          // Identity needles for test/hygiene.test.ts, read on the Node side because workerd has no
          // filesystem. A test-only binding, never deployed; `null` when the file is absent (a fresh clone).
          HYGIENE_NEEDLES: JSON.stringify(loadLocalIdentityNeedles(new URL('..', import.meta.url).pathname)),
        },
      },
    }),
  ],
  test: {
    globals: true,
    globalSetup: ['./test/global-setup.ts'],
    setupFiles: ['./test/setup-isolate.ts'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
