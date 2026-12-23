import type { Database } from 'bun:sqlite';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { assertInstant } from '@handspike/service/migrations.js';

import { needRaise, recordRaising } from '../store/state.js';

// The route the Hub reaches each Node's machine by over SSH (table `ssh_route` of migration 5):
// the address and port `ssh` takes, under which the Hub's known-hosts file pins the machine's keys,
// and the Hub's own account there. Adoption records it as soon as a first contact
// pins the machine's keys, and refuses to adopt the Node again by another route, or another Node
// by this one.

export type SshRoute = {
  readonly address: string;
  readonly port: number;
  readonly account: string;
};

export type SshRoutes = {
  /**
   * The route the Hub holds for `node`, or `undefined` for none, with the account the Agent runs as
   * there once adoption recorded it (migration 11).
   */
  get: (
    node: NodeIdentity,
  ) =>
    | (SshRoute & { readonly recordedAt: string; readonly managedAccount: string | undefined })
    | undefined;
  /**
   * Records the managed account for a later reinstall. Does nothing for a Node with no route.
   */
  recordManagedAccount: (node: NodeIdentity, account: string) => void;
  /** Every route the Hub holds, with its Node. */
  all: () => readonly (SshRoute & { readonly node: NodeIdentity })[];
  /** The Node whose route is `address` and `port`, or `undefined` for none. */
  nodeAt: (address: string, port: number) => NodeIdentity | undefined;
  /**
   * Records `node`'s route. Throws when the Hub already holds another one for it, or holds this
   * one for another Node.
   */
  record: (node: NodeIdentity, route: SshRoute, at: string) => void;
};

export function sshRoutes(database: Database): SshRoutes {
  const find = database.query<
    {
      address: string;
      port: number;
      account: string;
      recorded_at: string;
      managed_account: string | null;
    },
    [string]
  >('SELECT address, port, account, recorded_at, managed_account FROM ssh_route WHERE node = ?');
  const writeManaged = database.query('UPDATE ssh_route SET managed_account = ? WHERE node = ?');
  const everyRoute = database.query<
    { node: string; address: string; port: number; account: string },
    []
  >('SELECT node, address, port, account FROM ssh_route ORDER BY node');
  const findAt = database.query<{ node: string }, [string, number]>(
    'SELECT node FROM ssh_route WHERE address = ? AND port = ?',
  );
  const insert = database.query(
    'INSERT INTO ssh_route (node, address, port, account, recorded_at) VALUES (?, ?, ?, ?, ?)',
  );
  const get: SshRoutes['get'] = (node) => {
    const row = find.get(node);
    return row === null
      ? undefined
      : {
          account: row.account,
          address: row.address,
          managedAccount: row.managed_account ?? undefined,
          port: row.port,
          recordedAt: row.recorded_at,
        };
  };
  // A copy without the route would stop proving the managed SSH login after a network change.
  const record = (node: NodeIdentity, route: SshRoute, at: string) => {
    const held = get(node);
    if (held === undefined) {
      needRaise(database);
      insert.run(node, route.address, route.port, route.account, at);
      return;
    }
    if (
      held.address !== route.address ||
      held.port !== route.port ||
      held.account !== route.account
    ) {
      throw new Error(
        `The Hub reaches ${node} at ${held.address}:${String(held.port)} as ${held.account}, not ${route.address}:${String(route.port)} as ${route.account}.`,
      );
    }
  };
  return {
    all: () =>
      everyRoute.all().map((row) => ({
        account: row.account,
        address: row.address,
        node: nodeIdentitySchema.parse(row.node),
        port: row.port,
      })),
    get,
    nodeAt: (address, port) => {
      const row = findAt.get(address, port);
      return row === null ? undefined : nodeIdentitySchema.parse(row.node);
    },
    record: (node, route, at) => {
      assertInstant('at', at);
      recordRaising(database, () => {
        record(node, route, at);
      });
    },
    recordManagedAccount: (node, account) => {
      writeManaged.run(account, node);
    },
  };
}
