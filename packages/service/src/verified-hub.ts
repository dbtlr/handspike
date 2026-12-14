import { X509Certificate } from 'node:crypto';
import { checkServerIdentity } from 'node:tls';

import { hubOriginSchema } from '@handspike/api/credential.js';
import type { Fetch } from '@handspike/api/hub-client.js';
import { sha256OfDer } from '@handspike/api/pairing.js';

/**
 * The trust anchor `text` holds, as PEM written the one way `node:crypto` writes it, or
 * `undefined` when `text` is not the certificate of a certificate authority, which no caller may
 * take as an anchor (ADR-0051).
 */
export function trustAnchorOf(text: string): string | undefined {
  try {
    const certificate = new X509Certificate(text);
    return certificate.ca ? certificate.toString() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The SHA-256 of the DER form of the anchor certificate `anchor`, as a pairing request's signature
 * covers it (ADR-0053).
 */
export function anchorSha256(anchor: string): string {
  return sha256OfDer(new X509Certificate(anchor).raw);
}

/**
 * A caller's view of the Hub it was set up to trust (ADR-0051): the intended HTTPS `origin`, and
 * the certificate of the Hub's trust anchor, `anchor`, both supplied before the caller connects.
 * The caller accepts only a certificate that the anchor's key signed and that names the origin,
 * so a new serving certificate of the same anchor needs no new setup. The anchor replaces the
 * public roots; the signature is checked again here so trust never rests on the runtime's root
 * list alone.
 */
export function verifiedHub(origin: string, anchor: string) {
  if (!origin.startsWith('https://') || !hubOriginSchema.safeParse(origin).success) {
    throw new Error('A verified Hub requires an HTTPS origin.');
  }
  const authority = new X509Certificate(anchor);
  if (!authority.ca) {
    throw new Error("The Hub's trust anchor must be a certificate authority.");
  }
  const tls: NonNullable<Bun.WebSocketOptions['tls']> = {
    ca: anchor,
    checkServerIdentity(name, peer) {
      return new X509Certificate(peer.raw).verify(authority.publicKey)
        ? checkServerIdentity(name, peer)
        : new Error('Unexpected Hub certificate.');
    },
    rejectUnauthorized: true,
  };
  const send: Fetch = async (url, options) => {
    if (new URL(url).origin !== origin) {
      throw new Error('Unexpected Hub origin.');
    }
    // Never reuse a connection established under a different trust decision.
    return fetch(url, { ...options, keepalive: false, redirect: 'error', tls });
  };
  return { fetch: send, origin, tls };
}
