// Runs before every test file (vitest.config.ts setupFiles): the test worker's global fetch() is
// replaced by the mocked CDP facilitator (test/helpers/x402.ts), which answers `/supported`,
// `/verify` and `/settle` and throws on any other request, so no test can reach the real
// facilitator or the network.
import { facilitatorFetch } from './helpers/x402.js';

globalThis.fetch = facilitatorFetch as typeof fetch;
