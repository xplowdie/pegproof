import type { MiddlewareHandler } from 'hono';

/** Stable ETag over the serialized body. FNV-1a (not crypto): a cache validator that must be
 * deterministic for identical bodies across isolates. */
export function etagOf(body: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < body.length; i++) {
    h ^= body.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `W/"${h.toString(16)}-${body.length}"`;
}

/** The 304 for a conditional GET whose ETag matches. */
export function notModified(etag: string): Response {
  return new Response(null, { status: 304, headers: { ETag: etag, 'Access-Control-Allow-Origin': '*' } });
}

/** Adds an ETag and open CORS to every 200 GET, and answers 304 when the caller already has the
 * body, except on paid routes (`/api/v1/*`): there the payment has been settled by then, and a 304
 * would drop both the body and the payment receipt the caller paid for. */
export function etagMiddleware(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    if (c.req.method !== 'GET' || c.res.status !== 200) return;
    const body = await c.res.clone().text();
    const tag = etagOf(body);
    if (!c.req.path.startsWith('/api/v1/') && c.req.header('If-None-Match') === tag) {
      c.res = notModified(tag);
      return;
    }
    c.res.headers.set('ETag', tag);
    c.res.headers.set('Access-Control-Allow-Origin', '*');
  };
}
