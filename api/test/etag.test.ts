import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import { etagMiddleware } from '../src/etag.js';

/** The ETag middleware wraps the x402 gate, which settles the payment and adds its receipt
 * (`PAYMENT-RESPONSE` in x402 v2) after the route has run. A stand-in for that gate shows what a paying
 * caller gets back. */
function app() {
  const a = new Hono();
  a.use('*', etagMiddleware());
  a.use('/api/v1/*', async (c, next) => {
    await next();
    c.res.headers.set('PAYMENT-RESPONSE', 'receipt');
  });
  a.get('/free', (c) => c.json({ a: 1 }));
  a.get('/api/v1/token/X', (c) => c.json({ a: 1 }));
  return a;
}

describe('ETag middleware', () => {
  it('answers a free route 304 when the caller already has this body', async () => {
    const a = app();
    const tag = (await a.request('/free')).headers.get('ETag')!;
    expect(tag).toMatch(/^W\//);
    const again = await a.request('/free', { headers: { 'If-None-Match': tag } });
    expect(again.status).toBe(304);
  });

  it('never answers a paid route 304: the caller paid, so it gets the body and the receipt', async () => {
    const a = app();
    const first = await a.request('/api/v1/token/X');
    const tag = first.headers.get('ETag')!;
    const again = await a.request('/api/v1/token/X', { headers: { 'If-None-Match': tag } });
    expect(again.status).toBe(200);
    expect(again.headers.get('PAYMENT-RESPONSE')).toBe('receipt');
    expect(await again.json()).toEqual({ a: 1 });
  });
});
