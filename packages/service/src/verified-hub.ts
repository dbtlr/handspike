import { X509Certificate } from 'node:crypto';
import { checkServerIdentity } from 'node:tls';

/** Bind both HTTPS requests and WebSocket upgrades to the supplied Hub authority. */
export function verifiedHub(origin: string, anchor: string) {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.origin !== origin) {
    throw new Error('Expected an HTTPS origin.');
  }
  const authority = new X509Certificate(anchor);
  if (!authority.ca) {
    throw new Error('Expected a Hub authority.');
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
  return {
    fetch(path: string, options: BunFetchRequestInit) {
      const target = new URL(path, origin);
      if (target.origin !== origin) {
        throw new Error('Unexpected Hub origin.');
      }
      return fetch(target, { ...options, keepalive: false, redirect: 'error', tls });
    },
    origin,
    tls,
  };
}
