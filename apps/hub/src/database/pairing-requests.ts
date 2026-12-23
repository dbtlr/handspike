import type { Database } from 'bun:sqlite';

import { credentialHash, credentialHashSchema, newCredential } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import {
  approvalProof,
  endedPairingRequestKeptMs,
  pairingCodeDigest,
  pairingRequestLifetimeMs,
  pairingSignature,
  pendingPairingRequestsForOneNode,
  pendingPairingRequestsInAll,
  sameSignature,
} from '@handspike/api/pairing.js';
import type {
  PairingCode,
  PairingRequest,
  PairingRequestAnswer,
  PairingSignature,
} from '@handspike/api/pairing.js';
import { assertInstant } from '@handspike/service/migrations.js';

import { recordRaising } from '../store/state.js';
import { hubCredentialEntry } from '../store/store.js';
import { pairingWriter } from './credentials.js';
import type { SetAside } from './set-aside.js';

// The pairing requests the Hub holds. A pairing request holds a Node identity, the hashes
// of the credentials its Agent made, and its signature, and grants nothing: it is kept apart from
// the credentials the Hub accepts until an operator approves it with the code the Agent shows. The
// Hub never stores a code, only the digest of each one it spent, and nothing here returns or logs
// one.

/** What the Hub holds under a Node identity, as `node requests` shows it beside a pairing request. */
export type HeldUnderIdentity = 'nothing' | 'pairing' | 'revocation' | 'pair-again';

/** A pending pairing request, as `node requests` lists it. */
export type PendingPairingRequest = {
  /** The number an operator refuses it by. */
  readonly number: number;
  readonly node: NodeIdentity;
  readonly arrivedAt: string;
  readonly expiresAt: string;
  readonly held: HeldUnderIdentity;
};

/** A post's outcome: the pairing request's state, or `full` past either limit on pending ones. */
export type PostOutcome =
  | { readonly kind: 'held'; readonly answer: PairingRequestAnswer }
  | { readonly kind: 'full' };

/** What `node approve` asks: the one pending pairing request of `node` whose signature `code` makes. */
export type Approval = {
  readonly node: NodeIdentity;
  readonly code: PairingCode;
  /** Whether the operator gave `--replace`, which a Node the Hub holds as paired needs. */
  readonly replace: boolean;
  /** The SHA-256 of the DER form of the Hub's own trust anchor certificate. */
  readonly anchorSha256: string;
  readonly now: string;
};

/**
 * Possible outcomes of approving a pairing request.
 * - `approved`: the pairing is made; `replaced` when it ended a working pairing, and `setAside` for a
 *   Node the Hub held, with the work of its earlier pairing.
 * - `spent`: the Hub keeps the code's digest, because it was given before. It stays spent.
 * - `ended`: the code makes the signature of a pairing request that ended. It is now spent.
 * - `several`: the code makes the signature of more than one pairing request, under this identity
 *   or any other, which happens only when another party read it. It is now spent, and every
 *   pending one it matched is refused.
 * - `no-match`: the code makes no signature the Hub holds for that identity. It is not recorded.
 * - `paired`: the one it matches names a paired Node and `replace` was not given. It is not spent.
 */
export type ApprovalOutcome =
  | {
      readonly outcome: 'approved';
      readonly node: NodeIdentity;
      readonly replaced: boolean;
      readonly setAside: SetAside | undefined;
    }
  | { readonly outcome: 'spent' | 'ended' | 'several' | 'no-match' | 'paired' };

/** A refusal's outcome: the Node identity it named, or `not-pending` for a number naming none. */
export type RefusalOutcome =
  | { readonly outcome: 'refused'; readonly node: NodeIdentity }
  | { readonly outcome: 'not-pending' };

export type PairingRequests = {
  /**
   * Holds `request` as pending for 15 minutes from `now`. One the Hub already holds changes nothing
   * and answers its state. Past 4 pending for its Node identity or 64 in all, it is `full`.
   */
  post: (request: PairingRequest, now: string) => PostOutcome;
  /** The state of the pairing request `signature` at `now`, or `undefined` for one not held. */
  read: (signature: string, now: string) => PairingRequestAnswer | undefined;
  /** The pending pairing requests at `now`, in the order they arrived. */
  pending: (now: string) => PendingPairingRequest[];
  /** Approves a pairing request in one transaction. */
  approve: (approval: Approval) => ApprovalOutcome;
  /** Refuses the pending pairing request `number`, which ends it. */
  refuse: (number: number, now: string) => RefusalOutcome;
};

type RequestRow = {
  number: number;
  signature: string;
  node: string;
  agent_credential_sha256: string;
  cli_credential_sha256: string;
  arrived_at: string;
  expires_at: string;
  state: 'pending' | 'approved' | 'refused';
  hub_credential_sha256: string | null;
  proof: string | null;
};

const later = (instant: string, ms: number): string =>
  new Date(Date.parse(instant) + ms).toISOString();

const isPending = (row: Pick<RequestRow, 'expires_at' | 'state'>, now: string): boolean =>
  row.state === 'pending' && row.expires_at > now;

// The answer a read gives for a row the Hub still holds.
function answerOf(row: RequestRow, now: string): PairingRequestAnswer {
  if (row.state === 'approved' && row.hub_credential_sha256 !== null && row.proof !== null) {
    return {
      hub_credential_sha256: credentialHashSchema.parse(row.hub_credential_sha256),
      proof: row.proof,
      state: 'approved',
    };
  }
  if (row.state === 'refused') {
    return { state: 'refused' };
  }
  return isPending(row, now)
    ? { expires_at: row.expires_at, state: 'pending' }
    : { state: 'expired' };
}

/** What the Hub holds under `node`: a Node is paired while the Hub holds all three of its credentials. */
export function heldUnderIdentity(database: Database, node: string): HeldUnderIdentity {
  const row = database
    .query<{ revoked_at: string | null; hashes: number; hub: number }, [string, string, string]>(
      `SELECT revoked_at,
         (SELECT COUNT(*) FROM credential WHERE node = ?) AS hashes,
         EXISTS (SELECT 1 FROM store_entry WHERE name = ?) AS hub
       FROM node WHERE identity = ?`,
    )
    .get(node, hubCredentialEntry(node), node);
  if (row === null) {
    return 'nothing';
  }
  if (row.revoked_at !== null) {
    return 'revocation';
  }
  return row.hashes === 2 && row.hub === 1 ? 'pairing' : 'pair-again';
}

export function pairingRequests(database: Database): PairingRequests {
  const writePairing = pairingWriter(database);
  // Drops what the Hub no longer keeps: a pairing request that ended more than a day ago, and an
  // approved one whose pairing no longer stands, because its Node was paired again or revoked.
  const drop = database.query<unknown, [string]>(
    `DELETE FROM pairing_request
     WHERE (state = 'refused' AND ended_at <= ?1)
        OR (state = 'pending' AND expires_at <= ?1)
        OR (state = 'approved' AND NOT EXISTS (
              SELECT 1 FROM credential
              WHERE credential.node = pairing_request.node
                AND credential.kind = 'agent'
                AND credential.hash = pairing_request.agent_credential_sha256))`,
  );
  const findBySignature = database.query<RequestRow, [string]>(
    'SELECT * FROM pairing_request WHERE signature = ?',
  );
  const findAll = database.query<RequestRow, []>('SELECT * FROM pairing_request ORDER BY number');
  const countPending = database.query<{ all: number; one: number }, [string, string]>(
    `SELECT COUNT(*) AS "all", COALESCE(SUM(node = ?2), 0) AS one
     FROM pairing_request WHERE state = 'pending' AND expires_at > ?1`,
  );
  const insert = database.query(
    `INSERT INTO pairing_request
       (signature, node, agent_credential_sha256, cli_credential_sha256, arrived_at, expires_at, state)
     VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
  );
  const listPending = database.query<RequestRow, [string]>(
    `SELECT * FROM pairing_request WHERE state = 'pending' AND expires_at > ? ORDER BY number`,
  );
  const refuseOne = database.query<{ node: string }, [string, number, string]>(
    `UPDATE pairing_request SET state = 'refused', ended_at = ?1
     WHERE number = ?2 AND state = 'pending' AND expires_at > ?3
     RETURNING node`,
  );
  const refuseOthers = database.query(
    `UPDATE pairing_request SET state = 'refused', ended_at = ?1
     WHERE node = ?2 AND number <> ?3 AND state = 'pending' AND expires_at > ?1`,
  );
  const markApproved = database.query(
    `UPDATE pairing_request
     SET state = 'approved', ended_at = ?, hub_credential_sha256 = ?, proof = ?
     WHERE number = ?`,
  );
  const isSpent = database.query<{ one: number }, [string]>(
    'SELECT 1 AS one FROM spent_code WHERE digest = ?',
  );
  const spend = database.query(
    'INSERT INTO spent_code (digest, spent_at) VALUES (?, ?) ON CONFLICT (digest) DO NOTHING',
  );

  const dropAt = (now: string): void => {
    drop.run(later(now, -endedPairingRequestKeptMs));
  };

  const post = database.transaction((request: PairingRequest, now: string): PostOutcome => {
    dropAt(now);
    const held = findBySignature.get(request.signature);
    if (held !== null) {
      return { answer: answerOf(held, now), kind: 'held' };
    }
    const counts = countPending.get(now, request.node);
    if (
      (counts?.one ?? 0) >= pendingPairingRequestsForOneNode ||
      (counts?.all ?? 0) >= pendingPairingRequestsInAll
    ) {
      return { kind: 'full' };
    }
    const expiresAt = later(now, pairingRequestLifetimeMs);
    insert.run(
      request.signature,
      request.node,
      request.agent_credential_sha256,
      request.cli_credential_sha256,
      now,
      expiresAt,
    );
    return { answer: { expires_at: expiresAt, state: 'pending' }, kind: 'held' };
  });

  const read = database.transaction((signature: string, now: string) => {
    dropAt(now);
    const row = findBySignature.get(signature);
    return row === null ? undefined : answerOf(row, now);
  });

  const pending = database.transaction((now: string): PendingPairingRequest[] => {
    dropAt(now);
    return listPending.all(now).map((row) => ({
      arrivedAt: row.arrived_at,
      expiresAt: row.expires_at,
      held: heldUnderIdentity(database, row.node),
      node: nodeIdentitySchema.parse(row.node),
      number: row.number,
    }));
  });

  const approve = (approval: Approval): ApprovalOutcome => {
    const { anchorSha256, code, node, now } = approval;
    dropAt(now);
    const digest = pairingCodeDigest(code);
    if (isSpent.get(digest) !== null) {
      return { outcome: 'spent' };
    }
    // Every pairing request the Hub holds, under any Node identity: a party that read the code can
    // post one of its own under another identity, and the code must not approve it.
    const matches = findAll.all().filter((row) =>
      sameSignature(
        pairingSignature(code, {
          agentCredentialSha256: credentialHashSchema.parse(row.agent_credential_sha256),
          anchorSha256,
          cliCredentialSha256: credentialHashSchema.parse(row.cli_credential_sha256),
          node: row.node,
        }),
        row.signature,
      ),
    );
    const [only] = matches;
    // Nothing matched, or the one match names another identity: a wrong code or a wrong identity.
    if (only === undefined || (matches.length === 1 && only.node !== node)) {
      return { outcome: 'no-match' };
    }
    const pendingMatches = matches.filter((row) => isPending(row, now));
    const [request] = pendingMatches;
    if (matches.length > 1 || request === undefined) {
      spend.run(digest, now);
      for (const row of pendingMatches) {
        refuseOne.get(now, row.number, now);
      }
      return { outcome: matches.length > 1 ? 'several' : 'ended' };
    }
    const held = heldUnderIdentity(database, node);
    if (held === 'pairing' && !approval.replace) {
      return { outcome: 'paired' };
    }
    spend.run(digest, now);
    const hubCredential = newCredential('hub');
    const setAside = writePairing(
      node,
      {
        agentCredentialSha256: credentialHashSchema.parse(request.agent_credential_sha256),
        cliCredentialSha256: credentialHashSchema.parse(request.cli_credential_sha256),
      },
      hubCredential,
      now,
    );
    const hubCredentialSha256 = credentialHash(hubCredential);
    const signature: PairingSignature = request.signature;
    markApproved.run(
      now,
      hubCredentialSha256,
      approvalProof(code, { hubCredentialSha256, signature }),
      request.number,
    );
    refuseOthers.run(now, node, request.number);
    return { node, outcome: 'approved', replaced: held === 'pairing', setAside };
  };

  const refuse = database.transaction((number: number, now: string): RefusalOutcome => {
    dropAt(now);
    const row = refuseOne.get(now, number, now);
    return row === null
      ? { outcome: 'not-pending' }
      : { node: nodeIdentitySchema.parse(row.node), outcome: 'refused' };
  });

  return {
    approve: (approval) => {
      assertInstant('now', approval.now);
      return recordRaising(database, () => approve(approval));
    },
    pending: (now) => {
      assertInstant('now', now);
      return pending.immediate(now);
    },
    post: (request, now) => {
      assertInstant('now', now);
      return post.immediate(request, now);
    },
    read: (signature, now) => {
      assertInstant('now', now);
      return read.immediate(signature, now);
    },
    refuse: (number, now) => {
      assertInstant('now', now);
      return refuse.immediate(number, now);
    },
  };
}
