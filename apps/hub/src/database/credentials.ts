import type { Database } from 'bun:sqlite';

import type { Authenticate } from '@handspike/api/credential-middleware.js';
import { credentialHash, credentialHashSchema, newCredential } from '@handspike/api/credential.js';
import type { CredentialHash } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { assertInstant } from '@handspike/service/migrations.js';
import { EX_DATAERR, FatalError } from '@loomcli/core';

import { hubStore } from '../store/store.js';
import { hubCredentials } from './hub-credentials.js';

// The Hub's record of the Nodes it has paired and their credentials (ADR-0053, which carries these
// rules of ADR-0042 forward). A pairing records a Node's three credentials in one transaction;
// revoking ends them; and a presented Agent or CLI credential is found by its hash. The Hub keeps
// the hashes of the Agent and CLI credentials, never the credentials, and its own credential for
// each Agent through `./hub-credentials.ts`. Each pairing and each revocation raises the trust
// count in its own transaction (ADR-0052), so a database restored from before one is found out.
//
// An operator pairs a Node by approving its pairing request (`./pairing-requests.ts`), which
// records the hashes the Agent sent. `pair` and `record` make the Agent's and the CLI's credentials
// on the Hub instead, as a pairing bundle did; they stay for adoption until it moves onto the
// exchange, and for tests that need a paired Node.

/** Who presented an accepted credential: the Node it belongs to, and its kind. */
export type HubCaller = {
  readonly node: NodeIdentity;
  readonly kind: 'agent' | 'cli';
};

/**
 * What `pair` hands its caller: the Node's Agent and CLI credentials, and the hash of the Hub's
 * credential for its Agent. The Hub credential itself never leaves the Hub.
 */
export type IssuedCredentials = {
  readonly agentCredential: string;
  readonly cliCredential: string;
  readonly hubCredentialSha256: CredentialHash;
};

/** A whole set of a Node's three credentials, the Hub's own included, before any is recorded. */
export type CredentialSet = {
  readonly agentCredential: string;
  readonly cliCredential: string;
  readonly hubCredential: string;
};

/** Makes a new set of credentials for a Node, recording nothing. */
export function newCredentialSet(): CredentialSet {
  return {
    agentCredential: newCredential('agent'),
    cliCredential: newCredential('cli'),
    hubCredential: newCredential('hub'),
  };
}

/** A Node the Hub has paired, revoked or not. */
export type PairedNode = {
  readonly node: NodeIdentity;
  /** When the Hub last paired it. */
  readonly pairedAt: string;
  /** When the Hub revoked it, or `undefined` while it is paired. */
  readonly revokedAt: string | undefined;
  /** The origin at which the Hub reaches its Agent (ADR-0044), or `undefined` when none was given. */
  readonly agentOrigin: string | undefined;
};

export type RevokeOutcome = 'revoked' | 'already-revoked';

export type NodeCredentials = {
  /**
   * Pairs `node` at `now` with three credentials the Hub makes, in one transaction: records it, or
   * pairs again one already paired or revoked, and replaces all three of its credentials, so the
   * earlier ones stop working at once. An operator pairs through a pairing request instead.
   * It records `agentOrigin` as the origin of the Node's Agent, replacing any it held; without one,
   * the Node has no Agent address and the Hub pushes it no run (ADR-0044).
   */
  pair: (node: NodeIdentity, now: string, agentOrigin?: string) => IssuedCredentials;
  /**
   * Pairs `node` at `now` with a set `newCredentialSet` made, as `pair` does with a set of its
   * own: so a set can be handed to a Node first and recorded only once the Node holds it. Throws,
   * changing nothing, when the Node's pairing is no longer the one `planned` saw, so a `node
   * revoke` or an approval made while the set was handed over is never undone. Without `planned`
   * it records the set whatever the Node held.
   */
  record: (
    node: NodeIdentity,
    set: CredentialSet,
    now: string,
    planned: PlannedPairing | undefined,
    agentOrigin?: string,
  ) => void;
  /**
   * Revokes `node` at `now`: deletes its Agent and CLI credential hashes and its Hub credential,
   * and records when, keeping the Node's state and history. A Node already revoked is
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

/**
 * The pairing a caller planned a new set against: the hashes `pairingHashes` gave, and when the
 * Node was last paired and revoked, each `undefined` for a Node never paired. Any pairing or
 * revocation since changes one of them, unless both land in the millisecond of the earlier ones.
 */
export type PlannedPairing = {
  readonly hashes: PairingHashes | undefined;
  readonly pairedAt: string | undefined;
  readonly revokedAt: string | undefined;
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
  agent_origin: string | null;
};

/** The hashes of the Agent's and the CLI's credentials of one pairing, as the Hub keeps them. */
export type AgentAndCliHashes = {
  readonly agentCredentialSha256: CredentialHash;
  readonly cliCredentialSha256: CredentialHash;
};

/**
 * Writes a pairing of `node` at `now` inside the caller's transaction: records the Node, or pairs
 * again one already paired or revoked, replaces the hashes of its Agent and CLI credentials with
 * `hashes` and its Hub credential with `hubCredential`, records `agentOrigin` (or none), and raises
 * the trust count. The Node's earlier credentials stop working at once.
 */
export type WritePairing = (
  node: NodeIdentity,
  hashes: AgentAndCliHashes,
  hubCredential: string,
  now: string,
  agentOrigin: string | undefined,
) => void;

export function pairingWriter(database: Database): WritePairing {
  const hub = hubCredentials(database);
  const store = hubStore(database);
  const recordNode = database.query(
    `INSERT INTO node (identity, paired_at, revoked_at, agent_origin) VALUES (?, ?, NULL, ?)
     ON CONFLICT (identity) DO UPDATE
       SET paired_at = excluded.paired_at, revoked_at = NULL, agent_origin = excluded.agent_origin`,
  );
  const deleteHashes = database.query('DELETE FROM credential WHERE node = ?');
  const insertHash = database.query(
    'INSERT INTO credential (hash, node, kind, issued_at) VALUES (?, ?, ?, ?)',
  );
  return (node, hashes, hubCredential, now, agentOrigin) => {
    recordNode.run(node, now, agentOrigin ?? null);
    deleteHashes.run(node);
    insertHash.run(hashes.agentCredentialSha256, node, 'agent', now);
    insertHash.run(hashes.cliCredentialSha256, node, 'cli', now);
    hub.put(node, hubCredential);
    store.raiseTrustCount();
  };
}

export function nodeCredentials(database: Database): NodeCredentials {
  const hub = hubCredentials(database);
  const store = hubStore(database);
  const writePairing = pairingWriter(database);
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

  // Records a set; with `planned`, only while the Node's pairing is still the one it names.
  const record = database.transaction(
    (
      node: NodeIdentity,
      set: CredentialSet,
      now: string,
      planned: PlannedPairing | undefined,
      agentOrigin: string | undefined,
    ): void => {
      const hashes = readHashes(node);
      if (
        planned !== undefined &&
        ((findNode.get(node)?.revoked_at ?? undefined) !== planned.revokedAt ||
          findNode.get(node)?.paired_at !== planned.pairedAt ||
          hashes?.agentCredentialSha256 !== planned.hashes?.agentCredentialSha256 ||
          hashes?.hubCredentialSha256 !== planned.hashes?.hubCredentialSha256)
      ) {
        throw new Error(
          `The pairing of ${node} changed while this run paired it: it was revoked or paired again since. The Hub keeps that change.`,
        );
      }
      writePairing(
        node,
        {
          agentCredentialSha256: credentialHash(set.agentCredential),
          cliCredentialSha256: credentialHash(set.cliCredential),
        },
        set.hubCredential,
        now,
        agentOrigin,
      );
    },
  );

  const revoke = database.transaction((node: NodeIdentity, now: string): RevokeOutcome => {
    const row = findNode.get(node);
    if (row === null) {
      throw new UnknownNodeError(node);
    }
    if (row.revoked_at !== null) {
      return 'already-revoked';
    }
    deleteHashes.run(node);
    hub.remove(node);
    markRevoked.run(now, node);
    store.raiseTrustCount();
    return 'revoked';
  });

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
            agentOrigin: row.agent_origin ?? undefined,
            node: nodeIdentitySchema.parse(row.identity),
            pairedAt: row.paired_at,
            revokedAt: row.revoked_at ?? undefined,
          };
    },
    pair: (node, now, agentOrigin) => {
      assertInstant('now', now);
      const set = newCredentialSet();
      record.immediate(node, set, now, undefined, agentOrigin);
      return {
        agentCredential: set.agentCredential,
        cliCredential: set.cliCredential,
        hubCredentialSha256: credentialHash(set.hubCredential),
      };
    },
    pairingHashes: (node) => pairingHashes.deferred(node),
    record: (node, set, now, planned, agentOrigin) => {
      assertInstant('now', now);
      record.immediate(node, set, now, planned, agentOrigin);
    },
    revoke: (node, now) => {
      assertInstant('now', now);
      return revoke.immediate(node, now);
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
