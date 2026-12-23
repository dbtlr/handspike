import type { Database } from 'bun:sqlite';

import type { Authenticate } from '@handspike/api/credential-middleware.js';
import { credentialHash, credentialHashSchema } from '@handspike/api/credential.js';
import type { CredentialHash } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { assertInstant } from '@handspike/service/migrations.js';
import { EX_DATAERR, FatalError } from '@loomcli/core';

import { needRaise, recordRaising } from '../store/state.js';
import { hubCredentials } from './hub-credentials.js';
import { endPairing } from './set-aside.js';
import type { SetAside } from './set-aside.js';

// The Hub's record of the Nodes it has paired and their credentials.
// A pairing records a Node's three credentials in one transaction;
// revoking ends them; and a presented Agent or CLI credential is found by its hash. The Hub keeps
// the hashes of the Agent and CLI credentials, never the credentials, and its own credential for
// each Agent through `./hub-credentials.ts`. Each pairing and each revocation raises the trust
// count in its own transaction, so a database restored from before one is found out.
//
// A Node is paired only by approving its pairing request (`./pairing-requests.ts`), which records
// the hashes the Agent sent through `pairingWriter`; adoption approves one too. Tests that need a
// paired Node make one with `./pairing-fixture.ts`.

/** Who presented an accepted credential: the Node it belongs to, and its kind. */
export type HubCaller = {
  readonly node: NodeIdentity;
  readonly kind: 'agent' | 'cli';
};

/** A Node the Hub has paired, revoked or not. */
export type PairedNode = {
  readonly node: NodeIdentity;
  /** When the Hub last paired it. */
  readonly pairedAt: string;
  /** When the Hub revoked it, or `undefined` while it is paired. */
  readonly revokedAt: string | undefined;
};

export type RevokeOutcome =
  | { readonly outcome: 'revoked'; readonly setAside: SetAside }
  | { readonly outcome: 'already-revoked' };

export type NodeCredentials = {
  /**
   * Revokes `node` at `now`: deletes its Agent and CLI credential hashes and its Hub credential,
   * and records when, keeping the Node's state and history. The work its pairing authorized ends with
   * it (`./set-aside.ts`). A Node already revoked is
   * `already-revoked` and changes nothing. Throws `UnknownNodeError` for a Node the Hub never paired.
   */
  revoke: (node: NodeIdentity, now: string) => RevokeOutcome;
  /** Who presented the credential whose SHA-256 is `hash`, or `undefined` for none the Hub holds. */
  callerFor: (hash: CredentialHash) => HubCaller | undefined;
  /** The Node as the Hub recorded it, or `undefined` for one it never paired. */
  node: (node: NodeIdentity) => PairedNode | undefined;
  /**
   * The SHA-256 of the credentials the Hub holds for a paired Node's Agent: of the Agent's, and of
   * the Hub's own for that Agent. `undefined` for a Node never paired or revoked. A credential
   * itself never leaves this store through it.
   */
  pairingHashes: (node: NodeIdentity) => PairingHashes | undefined;
};

/** What the Agent's credential store must hold for the pairing the Hub holds, as hashes. */
export type PairingHashes = {
  readonly agentCredentialSha256: CredentialHash;
  readonly hubCredentialSha256: CredentialHash;
};

/** Revoking a Node the Hub has never paired. */
export class UnknownNodeError extends FatalError {
  static override readonly code = 'unknown-node';
  static override readonly exitCode = EX_DATAERR;

  constructor(node: NodeIdentity) {
    super(`The Hub has never paired ${node}, so it has nothing to revoke. Check the Node's name.`);
    this.name = 'UnknownNodeError';
  }
}

type NodeRow = {
  identity: string;
  paired_at: string;
  revoked_at: string | null;
};

/** The hashes of the Agent's and the CLI's credentials of one pairing, as the Hub keeps them. */
export type AgentAndCliHashes = {
  readonly agentCredentialSha256: CredentialHash;
  readonly cliCredentialSha256: CredentialHash;
};

/**
 * Writes a pairing of `node` at `now` inside the caller's transaction: records the Node, or pairs
 * again one already paired or revoked, and replaces the hashes of its Agent and CLI credentials with
 * `hashes` and its Hub credential with `hubCredential`. The Node's earlier credentials stop working at
 * once, and the work they authorized ends (`./set-aside.ts`), which it gives for a Node the Hub held.
 * The transaction is one of `recordRaising`, because a pairing raises the trust count.
 */
export type WritePairing = (
  node: NodeIdentity,
  hashes: AgentAndCliHashes,
  hubCredential: string,
  now: string,
) => SetAside | undefined;

export function pairingWriter(database: Database): WritePairing {
  const hub = hubCredentials(database);
  const recordNode = database.query(
    `INSERT INTO node (identity, paired_at, revoked_at) VALUES (?, ?, NULL)
     ON CONFLICT (identity) DO UPDATE SET paired_at = excluded.paired_at, revoked_at = NULL`,
  );
  const isHeld = database.query('SELECT 1 FROM node WHERE identity = ?');
  const deleteHashes = database.query('DELETE FROM credential WHERE node = ?');
  const insertHash = database.query(
    'INSERT INTO credential (hash, node, kind, issued_at) VALUES (?, ?, ?, ?)',
  );
  return (node, hashes, hubCredential, now) => {
    needRaise(database);
    // A revocation ended the work already, but the Hub could still note some for the Node since.
    const setAside =
      isHeld.get(node) === null ? undefined : endPairing(database, node, 'replaced', now);
    recordNode.run(node, now);
    deleteHashes.run(node);
    insertHash.run(hashes.agentCredentialSha256, node, 'agent', now);
    insertHash.run(hashes.cliCredentialSha256, node, 'cli', now);
    hub.put(node, hubCredential);
    return setAside;
  };
}

export function nodeCredentials(database: Database): NodeCredentials {
  const hub = hubCredentials(database);
  const findNode = database.query<NodeRow, [string]>('SELECT * FROM node WHERE identity = ?');
  const markRevoked = database.query('UPDATE node SET revoked_at = ? WHERE identity = ?');
  const deleteHashes = database.query('DELETE FROM credential WHERE node = ?');
  const findCaller = database.query<{ node: string; kind: string }, [string]>(
    'SELECT node, kind FROM credential WHERE hash = ?',
  );
  const findAgentHash = database.query<{ hash: string }, [string]>(
    "SELECT hash FROM credential WHERE node = ? AND kind = 'agent'",
  );

  const readHashes = (node: NodeIdentity): PairingHashes | undefined => {
    const agent = findAgentHash.get(node)?.hash;
    const hubCredential = hub.get(node);
    if (agent === undefined || hubCredential === undefined) {
      return undefined;
    }
    return {
      agentCredentialSha256: credentialHashSchema.parse(agent),
      hubCredentialSha256: credentialHash(hubCredential),
    };
  };
  // Both hashes from one snapshot, so a pairing between the two reads is never mixed with the last.
  const pairingHashes = database.transaction(readHashes);

  const revoke = (node: NodeIdentity, now: string): RevokeOutcome => {
    const row = findNode.get(node);
    if (row === null) {
      throw new UnknownNodeError(node);
    }
    if (row.revoked_at !== null) {
      return { outcome: 'already-revoked' };
    }
    needRaise(database);
    deleteHashes.run(node);
    hub.remove(node);
    markRevoked.run(now, node);
    return { outcome: 'revoked', setAside: endPairing(database, node, 'revoked', now) };
  };

  return {
    callerFor: (hash) => {
      const row = findCaller.get(hash);
      if (row === null || (row.kind !== 'agent' && row.kind !== 'cli')) {
        return undefined;
      }
      return { kind: row.kind, node: nodeIdentitySchema.parse(row.node) };
    },
    node: (node) => {
      const row = findNode.get(node);
      return row === null
        ? undefined
        : {
            node: nodeIdentitySchema.parse(row.identity),
            pairedAt: row.paired_at,
            revokedAt: row.revoked_at ?? undefined,
          };
    },
    pairingHashes: (node) => pairingHashes.deferred(node),
    revoke: (node, now) => {
      assertInstant('now', now);
      return recordRaising(database, () => revoke(node, now));
    },
  };
}

/**
 * The Hub's credential check over its store: the caller whose credential's hash the store holds,
 * when its kind is the one the caller's program presents. The store is read on every request, so a
 * revocation or a new pairing takes effect at once, without a restart.
 */
export function authenticateWith(
  store: Pick<NodeCredentials, 'callerFor'>,
): Authenticate<HubCaller> {
  return (credential, kind) => {
    const caller = store.callerFor(credentialHash(credential));
    // The stored kind always matches the credential's prefix, which `credentialCheck` has matched
    // to the sender's program, so this holds; it stays as a second guard on which program a
    // credential may speak for.
    return caller?.kind === kind ? caller : undefined;
  };
}
