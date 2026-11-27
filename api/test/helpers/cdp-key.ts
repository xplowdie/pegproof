/**
 * A throwaway CDP API key: an Ed25519 key pair generated with WebCrypto, never stored. The id and
 * the secret in the CDP format (base64 of the 32-byte seed followed by the 32-byte public key).
 * The one generator for both runtimes: vitest.config.ts (Node, the test pool's binding, per run)
 * and the tests themselves (workerd, a second key for a request). No imports, so Node can load it
 * from the config file.
 */
export async function throwawayCdpKey(): Promise<{ CDP_API_KEY_ID: string; CDP_API_KEY_SECRET: string }> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey('jwk', pair.privateKey)) as JsonWebKey;
  const b64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (ch) => ch.charCodeAt(0));
  const secretBytes = new Uint8Array([...b64url(jwk.d!), ...b64url(jwk.x!)]);
  return { CDP_API_KEY_ID: 'test-key-id', CDP_API_KEY_SECRET: btoa(String.fromCharCode(...secretBytes)) };
}
