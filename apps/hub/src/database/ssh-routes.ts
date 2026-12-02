import type { Database } from 'bun:sqlite';

import type { NodeIdentity } from '@handspike/api/identity.js';
import { assertInstant } from '@handspike/service/migrations.js';

// The route the Hub reaches each Node's machine by over SSH (table `ssh_route` of migration 5):
// the address and port `ssh` takes, under which the Hub's known-hosts file pins the machine's keys
// (ADR-0045), and the Hub's own account there. Adoption records it as soon as a first contact
// passes, and refuses to adopt the Node again by another route (ADR-0033).

export type SshRoute = {
  readonly address: string;
  readonly port: number;
  readonly account: string;
};

export type SshRoutes = {
  /** The route the Hub holds for `node`, or `undefined` for none. */
  get: (node: NodeIdentity) => (SshRoute & { readonly recordedAt: string }) | undefined;
  /** Records `node`'s route. Throws when the Hub already holds another one for it. */
  record: (node: NodeIdentity, route: SshRoute, at: string) => void;
};

export function sshRoutes(database: Database): SshRoutes {
  const find = database.query<
    { address: string; port: number; account: string; recorded_at: string },
    [string]
  >('SELECT address, port, account, recorded_at FROM ssh_route WHERE node = ?');
  const insert = database.query(
    'INSERT INTO ssh_route (node, address, port, account, recorded_at) VALUES (?, ?, ?, ?, ?)',
  );
  const get: SshRoutes['get'] = (node) => {
    const row = find.get(node);
    return row === null
      ? undefined
      : { account: row.account, address: row.address, port: row.port, recordedAt: row.recorded_at };
  };
  return {
    get,
    record: database.transaction((node: NodeIdentity, route: SshRoute, at: string) => {
      assertInstant('at', at);
      const held = get(node);
      if (held === undefined) {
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
    }),
  };
}
