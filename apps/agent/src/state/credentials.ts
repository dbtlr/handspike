import {
  credentialHashSchema,
  credentialSchema,
  hubOriginSchema,
} from '@handspike/api/credential.js';
import type { CredentialHash } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { z } from 'zod';

import { readAddOnlyFile, writeAddOnlyFile } from './add-only-file.js';
import type { AddOnlyObject } from './add-only-file.js';

// The Agent's credential store: `credentials.json` in the state folder, an add-only file
// (`./add-only-file.ts`). The Agent's `pair` command fills it from the pairing bundle (ADR-0042)
// with four keys, which every later version keeps:
//
// - `node`: the Node's identity.
// - `hub_origin`: the Hub's origin, the only place the Agent sends its credential.
// - `agent_credential`: the Agent's credential, which it presents to the Hub.
// - `hub_credential_sha256`: the SHA-256 of the Hub's credential, which the Agent checks every call
//   against, never the credential itself.

/** The credential store as this version reads it: it keeps every key it reads. */
export type CredentialStore = AddOnlyObject;

/** What the store says about pairing, once the Agent is paired. */
export type Pairing = {
  readonly node: NodeIdentity;
  readonly hubOrigin: string;
  readonly agentCredential: string;
  readonly hubCredentialSha256: CredentialHash;
};

// The pairing keys as the store holds them. A key a later version adds is ignored.
const storedPairingSchema = z.object({
  agent_credential: credentialSchema('agent'),
  hub_credential_sha256: credentialHashSchema,
  hub_origin: hubOriginSchema,
  node: nodeIdentitySchema,
});

/** What an unreadable credential store tells the operator to do. */
export const credentialRemedy =
  'Restore the file from a backup, or move it out of the state folder and have the Hub pair this Node again.';

/**
 * Reads the store at `path`. A missing file reads as `{}`. Throws `AddOnlyFileUnreadableError` for a
 * file that is not an add-only object, so an unreadable store stops the Agent at start, before the
 * log is opened or anything is moved aside.
 */
export function readCredentials(path: string): CredentialStore {
  return readAddOnlyFile(path, credentialRemedy);
}

/** Writes the store at `path` whole, keeping every key the caller passes; see `writeAddOnlyFile`. */
export function writeCredentials(
  path: string,
  store: CredentialStore,
  platform: NodeJS.Platform,
): void {
  writeAddOnlyFile(path, store, platform);
}

/**
 * The pairing the store holds, or `undefined` when it is not paired: a pairing key that is absent
 * or not valid reads as unpaired, and the Agent then refuses every call but health.
 */
export function pairingOf(store: CredentialStore): Pairing | undefined {
  const parsed = storedPairingSchema.safeParse(store);
  if (!parsed.success) {
    return undefined;
  }
  const { data } = parsed;
  return {
    agentCredential: data.agent_credential,
    hubCredentialSha256: data.hub_credential_sha256,
    hubOrigin: data.hub_origin,
    node: data.node,
  };
}

/** The store with the pairing's keys set, and every other key kept as it was read. */
export function withPairing(store: CredentialStore, pairing: Pairing): CredentialStore {
  return {
    ...store,
    agent_credential: pairing.agentCredential,
    hub_credential_sha256: pairing.hubCredentialSha256,
    hub_origin: pairing.hubOrigin,
    node: pairing.node,
  };
}
