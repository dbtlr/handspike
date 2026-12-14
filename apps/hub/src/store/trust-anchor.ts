import type { Database } from 'bun:sqlite';

import { makeTrustAnchor } from '@handspike/service/hub-identity.js';
import type { RunOpenssl, TrustAnchor } from '@handspike/service/hub-identity.js';
import type { Host } from '@loomcli/core';
import { z } from 'zod';

import { hubStore, trustAnchorEntry } from './store.js';

// The Hub's trust anchor (ADR-0051), kept as one entry of its store (ADR-0052). A Hub makes it the
// first time it serves TLS and never again, so a restart and a new serving certificate leave every
// caller's setup as it was. Only a reset of the store removes it. The shipped `serve` does not
// serve TLS, so it never calls this.

const anchorSchema = z.object({ certificate: z.string(), key: z.string() });

/**
 * The trust anchor of the Hub whose database is `database`: the one its store holds, or a new one,
 * made with `run` and kept, when it holds none. Throws when the entry does not open or is not an
 * anchor; the message names the entry and no key.
 */
export async function hubTrustAnchor(database: Database, run: RunOpenssl): Promise<TrustAnchor> {
  const store = hubStore(database);
  const kept = store.get(trustAnchorEntry);
  if (kept !== undefined) {
    return readAnchor(kept);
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

/** Runs `openssl` through the host, so a private key reaches it only on standard input. */
export function opensslThrough(host: Pick<Host, 'spawn'>): RunOpenssl {
  return async (args, input) => {
    const result = await host.spawn('openssl', args, { input }).exited;
    return result.kind === 'exited'
      ? { ok: result.code === 0, stderr: result.stderr.text, stdout: result.stdout.text }
      : { ok: false, stderr: '', stdout: '' };
  };
}
