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
 * credential in the store: it was paired before the store existed, or the store was reset since
 * (ADR-0052). Its Agent and CLI are still accepted, and the Hub pushes it no run.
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
