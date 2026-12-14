import type { Database } from 'bun:sqlite';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';

import { hubCredentialEntry } from '../store/store.js';

type NodeRow = {
  identity: string;
  revoked_at: string | null;
  heard_at: string | null;
  behind: number;
  has_hub_credential: number;
};

/**
 * How the Hub holds a Node it has paired. `pair-again` is a Node that is not revoked and has no Hub
 * credential in the store: it was paired by a pairing bundle (ADR-0053), or the store was reset
 * since (ADR-0052). After a reset its Agent and CLI are still accepted, and the Hub pushes it no
 * run.
 */
export type HeldPairing = 'paired' | 'revoked' | 'pair-again';

type PairingSummary = {
  readonly pairing: HeldPairing;
  readonly lastReportAt: string | null;
  readonly behind: boolean;
};

/** Read every pairing, its last report receipt and its behind mark in one database snapshot. */
export function pairingSummaries(database: Database): ReadonlyMap<string, PairingSummary> {
  const rows = database.query<NodeRow, []>(
    `SELECT n.identity, n.revoked_at, r.heard_at, b.node IS NOT NULL AS behind,
       e.name IS NOT NULL AS has_hub_credential
     FROM node AS n
     LEFT JOIN node_report AS r ON r.node = n.identity
     LEFT JOIN node_behind AS b ON b.node = n.identity
     LEFT JOIN store_entry AS e ON e.name = '${hubCredentialEntry('')}' || n.identity`,
  );
  const summaries = new Map<string, PairingSummary>();
  for (const row of rows.all()) {
    summaries.set(nodeIdentitySchema.parse(row.identity), {
      behind: row.behind === 1,
      lastReportAt: row.heard_at,
      pairing: heldPairing(row),
    });
  }
  return summaries;
}

function heldPairing(row: NodeRow): HeldPairing {
  if (row.revoked_at !== null) {
    return 'revoked';
  }
  return row.has_hub_credential === 1 ? 'paired' : 'pair-again';
}

/** The Nodes the Hub must pair again before it can push them a run, in identity order. */
export function nodesToPairAgain(database: Database): NodeIdentity[] {
  return [...pairingSummaries(database)]
    .filter(([, summary]) => summary.pairing === 'pair-again')
    .map(([node]) => nodeIdentitySchema.parse(node))
    .toSorted();
}

/** A Node as the database trusts it: when it was paired, and when it was revoked, if it was. */
export type TrustedNode = {
  readonly node: NodeIdentity;
  readonly pairing: HeldPairing;
  readonly pairedAt: string;
  readonly revokedAt: string | null;
};

/**
 * Every Node the database holds as paired or revoked, in identity order, for an operator who
 * confirms a restore (ADR-0052) to see whom the restored database trusts.
 */
export function trustedNodes(database: Database): TrustedNode[] {
  const summaries = pairingSummaries(database);
  return database
    .query<{ identity: string; paired_at: string; revoked_at: string | null }, []>(
      'SELECT identity, paired_at, revoked_at FROM node ORDER BY identity',
    )
    .all()
    .map((row) => {
      const node = nodeIdentitySchema.parse(row.identity);
      return {
        node,
        pairedAt: row.paired_at,
        pairing: summaries.get(node)?.pairing ?? 'paired',
        revokedAt: row.revoked_at,
      };
    });
}

/**
 * The state `node list` shows for an identity (ADR-0053): `pending` while the Hub holds only pending
 * pairing requests for it; `paired` once approved, until its Agent reports under that pairing;
 * `reported` from such a report; `ready` while its latest Agent connection is open and answered the
 * probe sent when it opened; `pair-again` while the Hub lacks one of its three credentials; and
 * `revoked`.
 */
export type NodeState = 'pending' | 'paired' | 'reported' | 'ready' | 'pair-again' | 'revoked';

type NodeStateSummary = {
  readonly state: NodeState;
  /** Whether a pending pairing request names the identity. */
  readonly pendingRequest: boolean;
  readonly lastReportAt: string | null;
  readonly behind: boolean;
};

type StateRow = {
  identity: string;
  paired_at: string;
  revoked_at: string | null;
  heard_at: string | null;
  behind: number;
  hashes: number;
  has_hub_credential: number;
};

/**
 * The state of every identity the Hub holds a Node or a pending pairing request for, at `now`, from
 * one database snapshot. A report counts for the pairing it was heard under when it was heard at or
 * after the pairing, since pairing replaces the Agent's credential at once. Readiness comes from
 * the record of Agent connections, so a connection left open by a `serve` that stopped without
 * closing it still reads as ready until the Hub starts again.
 */
export function nodeStates(database: Database, now: string): ReadonlyMap<string, NodeStateSummary> {
  return database
    .transaction(() => {
      const pending = new Set(
        database
          .query<{ node: string }, [string]>(
            `SELECT DISTINCT node FROM pairing_request WHERE state = 'pending' AND expires_at > ?`,
          )
          .all(now)
          .map((row) => row.node),
      );
      const ready = new Set(
        database
          .query<{ node: string }, []>(
            `SELECT latest.node FROM agent_connection AS latest
           WHERE latest.opened = (SELECT MAX(opened) FROM agent_connection WHERE node = latest.node)
             AND latest.ready_at IS NOT NULL AND latest.closed_at IS NULL`,
          )
          .all()
          .map((row) => row.node),
      );
      const rows = database
        .query<StateRow, []>(
          `SELECT n.identity, n.paired_at, n.revoked_at, r.heard_at, b.node IS NOT NULL AS behind,
           (SELECT COUNT(*) FROM credential AS c WHERE c.node = n.identity) AS hashes,
           e.name IS NOT NULL AS has_hub_credential
         FROM node AS n
         LEFT JOIN node_report AS r ON r.node = n.identity
         LEFT JOIN node_behind AS b ON b.node = n.identity
         LEFT JOIN store_entry AS e ON e.name = '${hubCredentialEntry('')}' || n.identity`,
        )
        .all();
      const states = new Map<string, NodeStateSummary>();
      for (const row of rows) {
        states.set(row.identity, {
          behind: row.behind === 1,
          lastReportAt: row.heard_at,
          pendingRequest: pending.has(row.identity),
          state: stateOf(row, ready.has(row.identity)),
        });
      }
      for (const node of pending) {
        if (!states.has(node)) {
          states.set(node, {
            behind: false,
            lastReportAt: null,
            pendingRequest: true,
            state: 'pending',
          });
        }
      }
      return states;
    })
    .deferred();
}

function stateOf(row: StateRow, ready: boolean): NodeState {
  if (row.revoked_at !== null) {
    return 'revoked';
  }
  if (row.hashes !== 2 || row.has_hub_credential !== 1) {
    return 'pair-again';
  }
  // A machine is a Node only from its first report under this pairing (ADR-0053), so a connection
  // that is ready before that report leaves the pairing in the paired state.
  if (row.heard_at === null || row.heard_at < row.paired_at) {
    return 'paired';
  }
  return ready ? 'ready' : 'reported';
}
