import type { Database } from 'bun:sqlite';

import { credentialHash, newCredential } from '@handspike/api/credential.js';
import type { CredentialHash } from '@handspike/api/credential.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { assertInstant } from '@handspike/service/migrations.js';

import { pairingWriter } from './credentials.js';

// Test support, never imported by shipped code: a complete pairing in a Hub's database, written
// directly, as an approved pairing request writes it (ADR-0053). The Hub itself pairs a Node only
// through `./pairing-requests.ts`.

/** A Node's three credentials, which a test presents for it, and the hash its Agent keeps. */
export type TestPairing = {
  readonly agentCredential: string;
  readonly cliCredential: string;
  readonly hubCredential: string;
  readonly hubCredentialSha256: CredentialHash;
};

/**
 * Pairs `node` in `database` at `now`, in one transaction: the hashes of a new Agent and CLI
 * credential, a new Hub credential in the store, and the trust count raised. It pairs again a Node
 * already paired or revoked, and records `agentOrigin` as its Agent's address, or none.
 */
export function pairForTest(
  database: Database,
  node: NodeIdentity,
  now: string,
  agentOrigin?: string,
): TestPairing {
  assertInstant('now', now);
  const agentCredential = newCredential('agent');
  const cliCredential = newCredential('cli');
  const hubCredential = newCredential('hub');
  const write = pairingWriter(database);
  database
    .transaction(() => {
      write(
        node,
        {
          agentCredentialSha256: credentialHash(agentCredential),
          cliCredentialSha256: credentialHash(cliCredential),
        },
        hubCredential,
        now,
        agentOrigin,
      );
    })
    .immediate();
  return {
    agentCredential,
    cliCredential,
    hubCredential,
    hubCredentialSha256: credentialHash(hubCredential),
  };
}
