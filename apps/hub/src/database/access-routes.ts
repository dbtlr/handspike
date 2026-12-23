import type { Database } from 'bun:sqlite';

import type { NodeIdentity } from '@handspike/api/identity.js';

import { accessSshSchema } from '../access/recipe.js';
import type { AccessSsh } from '../access/recipe.js';
import { sameKeys } from '../ssh/known-hosts.js';
import { needRaise, recordRaising } from '../store/state.js';

type Row = { node: string; ssh: string };

/** The approved server access route, independent of adoption and automatic reinstall. */
export function accessRoute(database: Database, node: NodeIdentity): AccessSsh | undefined {
  const row = database.query<Row, [string]>('SELECT * FROM access_route WHERE node = ?').get(node);
  return row ? accessSshSchema.parse(JSON.parse(row.ssh)) : undefined;
}

type Machine = Pick<AccessSsh, 'address' | 'port' | 'host_keys' | 'managed_account'>;

export const fixedRouteMessage =
  'The approved SSH route is fixed. Handspike cannot change it yet. Restore the approved address, port, host keys, administrator, managed account and Agent state folder, or manage access separately.';

/** Only fixed local diagnostics may pass through to access and adoption. */
export class AccessPinError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AccessPinError';
  }
}

/** Both adoption and access must honor the same pins, including a machine under another name. */
export function checkAccessPins(database: Database, node: NodeIdentity, route: Machine): void {
  for (const row of database.query<Row, []>('SELECT * FROM access_route').all()) {
    const held = accessSshSchema.parse(JSON.parse(row.ssh));
    const sameAddress = held.address === route.address && held.port === route.port;
    if (row.node === node) {
      if (
        !sameAddress ||
        !sameKeys(held.host_keys, route.host_keys) ||
        held.managed_account !== route.managed_account
      ) {
        throw new AccessPinError(fixedRouteMessage);
      }
    } else if (sameAddress || held.host_keys.some((key) => route.host_keys.includes(key))) {
      throw new AccessPinError(
        'Another Node holds this SSH route or host key. Verify the machine identity.',
      );
    }
  }
}

/**
 * Called only after explicit approval and verification of the connection and pairing. A new route
 * raises the trust count: a copy without it would stop proving the administrator's SSH login after a
 * network change.
 */
export function recordAccessRoute(database: Database, node: NodeIdentity, route: AccessSsh): void {
  recordRaising(database, () => {
    checkAccessPins(database, node, route);
    const held = accessRoute(database, node);
    if (held) {
      if (held.administrator !== route.administrator || held.agent_state !== route.agent_state) {
        throw new AccessPinError(fixedRouteMessage);
      }
      return;
    }
    needRaise(database);
    database.run('INSERT INTO access_route (node, ssh) VALUES (?, ?)', [
      node,
      JSON.stringify(route),
    ]);
  });
}
