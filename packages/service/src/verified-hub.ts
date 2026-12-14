import { X509Certificate } from 'node:crypto';
import { checkServerIdentity } from 'node:tls';

import { hubOriginSchema } from '@handspike/api/credential.js';
import type { Fetch } from '@handspike/api/hub-client.js';

/** The rig supplies a single trusted Hub certificate before either client connects (ADR-0051). */
export function verifiedHub(origin: string, cert: string) {
  if (!origin.startsWith('https://') || !hubOriginSchema.safeParse(origin).success) {
    throw new Error('A verified Hub requires an HTTPS origin.');
  }
  const expected = new X509Certificate(cert).raw;
  const tls: NonNullable<Bun.WebSocketOptions['tls']> = {
    ca: cert,
    checkServerIdentity(name, peer) {
      return expected.equals(peer.raw)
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
