/**
 * test/shims/url.ts stands in for the bare "url" module when the test pool pre-bundles
 * @x402/extensions (vitest.config.ts). Its domainToASCII must not accept a host that Node's would
 * refuse: an invalid domain is '' in both.
 */
import { describe, it, expect } from 'vitest';
import { domainToASCII } from './shims/url.js';

describe('the url shim: domainToASCII', () => {
  it.each([
    ['example.com', 'example.com'],
    ['EXAMPLE.com', 'example.com'],
    ['münchen.de', 'xn--mnchen-3ya.de'],
    ['xn--mnchen-3ya.de', 'xn--mnchen-3ya.de'],
    ['127.0.0.1', '127.0.0.1'],
  ])('%s → %s (as Node)', (input, expected) => {
    expect(domainToASCII(input)).toBe(expected);
  });

  // Node answers '' for all of these except '/', '?', '#' and '\\', where Node 20 returns the part
  // before the character; the shim answers '' for those too (stricter, never a different host).
  it.each(['a/b', 'a?b', 'a#b', 'a@b', 'a:b', 'a:80', 'user@host', 'host/path', 'a\\b', '', '  ', 'a b', 'a|b', 'a^b', 'a<b', 'a%2Fb', 'xn--zz'])(
    '%j → "" (invalid domain)',
    (input) => {
      expect(domainToASCII(input)).toBe('');
    }
  );
});
