import type { Database } from 'bun:sqlite';

import { nodeIdentitySchema } from '@handspike/api/identity.js';

type NodeRow = {
  identity: string;
  revoked_at: string | null;
  heard_at: string | null;
  behind: number;
};

type PairingSummary = {
  readonly pairing: 'paired' | 'revoked';
  readonly lastReportAt: string | null;
  readonly behind: boolean;
};

/** Read every pairing, its last report receipt and its behind mark in one database snapshot. */
export function pairingSummaries(database: Database): ReadonlyMap<string, PairingSummary> {
  const rows = database.query<NodeRow, []>(
    `SELECT n.identity, n.revoked_at, r.heard_at, b.node IS NOT NULL AS behind
     FROM node AS n
     LEFT JOIN node_report AS r ON r.node = n.identity
     LEFT JOIN node_behind AS b ON b.node = n.identity`,
  );
  const summaries = new Map<string, PairingSummary>();
  for (const row of rows.all()) {
    summaries.set(nodeIdentitySchema.parse(row.identity), {
      behind: row.behind === 1,
      lastReportAt: row.heard_at,
      pairing: row.revoked_at === null ? 'paired' : 'revoked',
    });
  }
  return summaries;
}
