import {
  credentialHashSchema,
  credentialSchema,
  hubOriginSchema,
} from '@handspike/api/credential.js';
import type { CredentialHash } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { trustAnchorOf } from '@handspike/service/verified-hub.js';
import { z } from 'zod';

import { readAddOnlyFile, writeAddOnlyFile } from './add-only-file.js';
import type { AddOnlyObject } from './add-only-file.js';

// The Agent's credential store: `credentials.json` in the state folder, an add-only file
// (`./add-only-file.ts`). The Agent's `pair` command fills it once the Hub approved its pairing
// request (ADR-0053), with five keys, which every later version keeps:
//
// - `node`: the Node's identity.
// - `hub_origin`: the Hub's HTTPS origin, the only place the Agent sends its credential.
// - `hub_anchor`: the certificate of the Hub's trust anchor, as PEM, which the Agent took at
//   pairing and verifies the Hub by on every call (ADR-0051).
// - `agent_credential`: the Agent's credential, which it made and presents to the Hub.
// - `hub_credential_sha256`: the SHA-256 of the Hub's credential, which the Agent checks every call
//   against, never the credential itself.
//
// A store a pairing bundle wrote holds no anchor and names a plain HTTP origin, so it reads as
// unpaired, and the Node is paired again (ADR-0053).

/** The credential store as this version reads it: it keeps every key it reads. */
export type CredentialStore = AddOnlyObject;

/** What the store says about pairing, once the Agent is paired. */
export type Pairing = {
  readonly node: NodeIdentity;
  readonly hubOrigin: string;
  /** The certificate of the Hub's trust anchor, as PEM. */
  readonly hubAnchor: string;
  readonly agentCredential: string;
  readonly hubCredentialSha256: CredentialHash;
};

/** Whether `text` is the PEM of a certificate authority's certificate, as a trust anchor is. */
export function isAnchorCertificate(text: string): boolean {
  return trustAnchorOf(text) !== undefined;
}

// The pairing keys as the store holds them. A key a later version adds is ignored.
const storedPairingSchema = z.object({
  agent_credential: credentialSchema('agent'),
  hub_anchor: z.string().refine(isAnchorCertificate, 'Not the certificate of a trust anchor.'),
  hub_credential_sha256: credentialHashSchema,
  hub_origin: hubOriginSchema,
  node: nodeIdentitySchema,
});

/** What an unreadable credential store tells the operator to do. */
export const credentialRemedy =
  "Restore the file from a backup, or move it out of the state folder and pair this Node again with the Agent's pair.";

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
 * or not valid reads as unpaired, an anchor and an HTTPS origin included (ADR-0053), and the Agent
 * then never checks in and opens no Agent connection, so no call of the Hub reaches it.
 */
export function pairingOf(store: CredentialStore): Pairing | undefined {
  const parsed = storedPairingSchema.safeParse(store);
  if (!parsed.success) {
    return undefined;
  }
  const { data } = parsed;
  return {
    agentCredential: data.agent_credential,
    hubAnchor: data.hub_anchor,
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
    hub_anchor: pairing.hubAnchor,
    hub_credential_sha256: pairing.hubCredentialSha256,
    hub_origin: pairing.hubOrigin,
    node: pairing.node,
  };
}
