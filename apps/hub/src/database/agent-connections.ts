import type { Database } from 'bun:sqlite';

import type { NodeIdentity } from '@handspike/api/identity.js';
import { assertInstant } from '@handspike/service/migrations.js';

import { invalidateProof } from './network-hold.js';

// The serving Hub's record of its Agent connections (ADR-0053): when each opened, when it answered
// the probe the Hub sent at its opening, and when it closed. `node list` reads it to say which
// Nodes are ready. A Hub that stops without closing its connections leaves them recorded as open
// until it starts again and records every one as closed, which is the one inaccuracy ADR-0053
// accepts.

export type AgentConnections = {
  /** Records that the connection `connection`, a UUID, opened for `node` at `now`. */
  opened: (connection: string, node: NodeIdentity, now: string) => void;
  /** Records that the connection answered the probe the Hub sent when it opened. */
  ready: (connection: string, now: string) => void;
  /** Records that the connection closed, keeping an earlier time when it was recorded before. */
  closed: (connection: string, now: string) => void;
  /** Records every connection still recorded as open as closed, as `serve` does when it starts. */
  closeAll: (now: string) => void;
  /** The Nodes whose latest connection is open and answered its probe. */
  readyNodes: () => ReadonlySet<string>;
};

export function agentConnections(database: Database): AgentConnections {
  const insert = database.query(
    `INSERT INTO agent_connection (connection, node, opened, opened_at)
     VALUES (?1, ?2, (SELECT COALESCE(MAX(opened), 0) + 1 FROM agent_connection), ?3)`,
  );
  const markReady = database.query(
    'UPDATE agent_connection SET ready_at = ?1 WHERE connection = ?2 AND closed_at IS NULL',
  );
  const markClosed = database.query(
    'UPDATE agent_connection SET closed_at = ?1 WHERE connection = ?2 AND closed_at IS NULL',
  );
  const closeAll = database.query(
    'UPDATE agent_connection SET closed_at = ? WHERE closed_at IS NULL',
  );
  const ready = database.query<{ node: string }, []>(
    `SELECT latest.node FROM agent_connection AS latest
     WHERE latest.opened = (SELECT MAX(opened) FROM agent_connection WHERE node = latest.node)
       AND latest.ready_at IS NOT NULL AND latest.closed_at IS NULL`,
  );
  return {
    closeAll: (now) => {
      assertInstant('now', now);
      database
        .transaction(() => {
          closeAll.run(now);
          invalidateProof(database, now);
        })
        .immediate();
    },
    closed: (connection, now) => {
      assertInstant('now', now);
      database
        .transaction(() => {
          markClosed.run(now, connection);
          invalidateProof(database, now, connection);
        })
        .immediate();
    },
    opened: (connection, node, now) => {
      assertInstant('now', now);
      insert.run(connection, node, now);
    },
    ready: (connection, now) => {
      assertInstant('now', now);
      markReady.run(now, connection);
    },
    readyNodes: () => new Set(ready.all().map((row) => row.node)),
  };
}
