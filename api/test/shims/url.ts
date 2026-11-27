// Test-only stand-in for the bare "url" module, used when vitest.config.ts pre-bundles
// @x402/extensions for the test pool. @x402/extensions imports only `domainToASCII` from "url";
// workerd's own node:url has it (and wrangler's production bundle uses that one), but the test pool
// answers "url" with a minimal shim of its own that lacks it.
//
// @x402/extensions calls it in one place: validating a route's optional `iconUrl` (which the gate
// does not set), on the hostname of an already-parsed WHATWG URL, which cannot contain any of the
// characters below. The shim is still kept no looser than Node.

/** Characters that cannot appear in a domain (WHATWG forbidden host code points, plus '%' and
 * whitespace). Node answers '' for most of them; for '/', '?', '#' and '\' Node 20 returns the part
 * before the character instead. The shim answers '' for all: an invalid domain, never a shorter one. */
const NOT_IN_A_DOMAIN = /[\s/?#@:\\%<>[\]^|]/;

/** True when an `xn--` label's payload is complete, valid Punycode (RFC 3492 decoding, run only
 * for validity) of code points that are not controls or surrogates; full IDNA mapping is not
 * attempted. Newer workerd URL parsers accept an `xn--` label without decoding it; Node rejects
 * one that does not decode (`xn--zz`), so the shim checks it itself. */
function punycodeDecodes(payload: string): boolean {
  if (payload === '' || payload.endsWith('-')) return false;
  const base = 36, tMin = 1, tMax = 26, skew = 38, damp = 700;
  const dash = payload.lastIndexOf('-');
  const basic = dash > 0 ? payload.slice(0, dash) : '';
  if (/[^\x00-\x7f]/.test(basic)) return false;
  const digits = dash > 0 ? payload.slice(dash + 1) : payload;
  let out = basic.length, n = 128, i = 0, bias = 72;
  for (let pos = 0; pos < digits.length; ) {
    const oldI = i;
    for (let w = 1, k = base; ; k += base) {
      if (pos >= digits.length) return false; // a number cut short
      const c = digits.charCodeAt(pos++);
      const digit = c >= 48 && c <= 57 ? c - 22 : c >= 97 && c <= 122 ? c - 97 : c >= 65 && c <= 90 ? c - 65 : base;
      if (digit >= base) return false;
      i += digit * w;
      const t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias;
      if (digit < t) break;
      w *= base - t;
      if (i > 0x7fffffff || w > 0x7fffffff) return false;
    }
    out += 1;
    let delta = oldI === 0 ? Math.floor((i - oldI) / damp) : (i - oldI) >> 1;
    delta += Math.floor(delta / out);
    let k = 0;
    for (; delta > ((base - tMin) * tMax) >> 1; k += base) delta = Math.floor(delta / (base - tMin));
    bias = k + Math.floor(((base - tMin + 1) * delta) / (delta + skew));
    n += Math.floor(i / out);
    i %= out;
    // A control character (C0/C1) or a surrogate is never a valid IDNA code point.
    if (n > 0x10ffff || n < 0xa0 || (n >= 0xd800 && n <= 0xdfff)) return false;
    i += 1;
  }
  return true;
}

/** IDNA-to-ASCII through WHATWG host parsing; '' for an invalid domain, like Node. */
export function domainToASCII(domain: string): string {
  if (domain === '' || NOT_IN_A_DOMAIN.test(domain)) return '';
  try {
    const host = new URL(`http://${domain}`).hostname;
    return host.split('.').every((label) => !label.startsWith('xn--') || punycodeDecodes(label.slice(4))) ? host : '';
  } catch {
    return '';
  }
}
