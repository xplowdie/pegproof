/**
 * x402-gate.ts's WorkersHTTPResourceServer answers `{}` from the `routes` getter so that @x402/hono
 * skips its build-time Bazaar validation (Ajv, `new Function`, refused on Workers). That is safe
 * only while @x402/hono reads `routes` for nothing else: these checks read the pinned package
 * source (the ESM build wrangler bundles) and fail on any other read, so an upgrade that starts
 * using `routes` elsewhere cannot slip through. The behavioural side (declarations still in every
 * 402, no code generated from strings, settlement bodies unchanged) is in x402-v2.test.ts.
 */
import { describe, it, expect } from 'vitest';
import honoEsm from '../node_modules/@x402/hono/dist/esm/index.mjs?raw';
import honoPackage from '../node_modules/@x402/hono/package.json?raw';
import coreHttpServer from '../node_modules/@x402/core/dist/esm/chunk-FV2JN4FK.mjs?raw';

describe('@x402/hono reads httpServer.routes only for the Bazaar check', () => {
  it('the pinned version is 2.28.0', () => {
    expect(JSON.parse(honoPackage).version).toBe('2.28.0');
  });

  it('every `.routes` read in @x402/hono is the Bazaar check', () => {
    const reads = honoEsm
      .split('\n')
      .filter((line) => /\.routes\b/.test(line))
      .map((line) => line.trim());
    expect(reads).toEqual(['if (checkIfBazaarNeeded(httpServer.routes)) {', 'validateBazaarRouteExtensions(httpServer.routes);']);
  });

  it('@x402/core\'s HTTP server works from routesConfig / compiledRoutes, never this.routes', () => {
    expect(coreHttpServer).toContain('this.routesConfig = routes;');
    expect(coreHttpServer).not.toMatch(/this\.routes\b/);
  });
});

describe('@x402/core reads the payment header only in extractPayment (x402-gate.ts overrides it)', () => {
  it('processHTTPRequest gets the payment from this.extractPayment(adapter), once', () => {
    expect(coreHttpServer.match(/this\.extractPayment\(/g)).toEqual(['this.extractPayment(']);
    expect(coreHttpServer).toContain('const paymentPayload = this.extractPayment(adapter);');
  });

  it('the PAYMENT-SIGNATURE header is read nowhere else in the server', () => {
    const reads = coreHttpServer.split('\n').filter((l) => /getHeader\(\s*["']payment-signature["']/i.test(l));
    expect(reads.map((l) => l.trim())).toEqual([
      'const header = adapter.getHeader("payment-signature") || adapter.getHeader("PAYMENT-SIGNATURE");',
    ]);
  });
});

