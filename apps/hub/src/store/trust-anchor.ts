import type { Database } from 'bun:sqlite';

import { sha256OfDer } from '@handspike/api/pairing.js';
import { makeTrustAnchor } from '@handspike/service/hub-identity.js';
import type { RunOpenssl, TrustAnchor } from '@handspike/service/hub-identity.js';
import type { Host } from '@loomcli/core';
import { z } from 'zod';

import { hubStore, trustAnchorEntry } from './store.js';

// The Hub's trust anchor (ADR-0051), kept as one entry of its store (ADR-0052). A Hub makes it the
// first time it serves TLS and never again, so a restart and a new serving certificate leave every
// caller's setup as it was. Only a reset of the store removes it. `node approve` reads it to compute
// the signatures of the pairing requests it holds (ADR-0053).

const anchorSchema = z.object({ certificate: z.string(), key: z.string() });

/**
 * The trust anchor of the Hub whose database is `database`: the one its store holds, or a new one,
 * made with `run` and kept, when it holds none. Throws when the entry does not open or is not an
 * anchor; the message names the entry and no key.
 */
export async function hubTrustAnchor(database: Database, run: RunOpenssl): Promise<TrustAnchor> {
  const store = hubStore(database);
  const kept = storedTrustAnchor(database);
  if (kept !== undefined) {
    return kept;
  }
  const made = await makeTrustAnchor(run);
  // Another Hub process may have made one while openssl ran. The first one kept is the anchor.
  return database
    .transaction((): TrustAnchor => {
      const raced = store.get(trustAnchorEntry);
      if (raced !== undefined) {
        return readAnchor(raced);
      }
      store.put(trustAnchorEntry, JSON.stringify(made));
      return made;
    })
    .immediate();
}

/**
 * The trust anchor the store of `database` holds, or `undefined` before the Hub first served. Throws
 * as `hubTrustAnchor` does for an entry that is not an anchor.
 */
export function storedTrustAnchor(database: Database): TrustAnchor | undefined {
  const kept = hubStore(database).get(trustAnchorEntry);
  return kept === undefined ? undefined : readAnchor(kept);
}

function readAnchor(text: string): TrustAnchor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const anchor = anchorSchema.safeParse(parsed);
  if (!anchor.success) {
    // The parser's and the schema's messages quote the text, which holds the anchor's key.
    throw new Error(`The store entry ${trustAnchorEntry} is not a trust anchor.`);
  }
  return anchor.data;
}

/**
 * The SHA-256 of the DER form of an anchor certificate given as PEM, as a pairing request's
 * signature covers it (ADR-0053). The DER form is the base64 body of the PEM.
 */
export function anchorSha256(certificate: string): string {
  const body = certificate
    .replace(/-----BEGIN CERTIFICATE-----/u, '')
    .replace(/-----END CERTIFICATE-----[\s\S]*$/u, '')
    .replaceAll(/\s/gu, '');
  return sha256OfDer(Buffer.from(body, 'base64'));
}

/** Runs `openssl` through the host, so a private key reaches it only on standard input. */
export function opensslThrough(host: Pick<Host, 'spawn'>): RunOpenssl {
  return async (args, input) => {
    const result = await host.spawn('openssl', args, { input }).exited;
    return result.kind === 'exited'
      ? { ok: result.code === 0, stderr: result.stderr.text, stdout: result.stdout.text }
      : { ok: false, stderr: '', stdout: '' };
  };
}
