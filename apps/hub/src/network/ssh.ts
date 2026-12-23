import type { Database } from 'bun:sqlite';
import { randomBytes, randomUUID } from 'node:crypto';
import { access, stat, constants } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import type { NodeIdentity } from '@handspike/api/identity.js';
import { pairingProof } from '@handspike/engine/formulas/adoption/pairing.js';

import { verifyAdministrator } from '../access/administrator.js';
import type { AdministratorContext } from '../access/administrator.js';
import { agentPaths } from '../adoption/adopt.js';
import { accessRoute } from '../database/access-routes.js';
import { nodeCredentials } from '../database/credentials.js';
import { sshRoutes } from '../database/ssh-routes.js';
import type { SshConnection } from '../ssh/connection.js';
import { knownHostsName, pinnedKeys, readKnownHosts } from '../ssh/known-hosts.js';
import type { CheckSsh } from './recovery.js';

// Only the presence of a readable file enters a plan. OpenSSH alone reads its contents.
export async function localIdentity(cwd: string, given: string | undefined) {
  if (!given) {
    return undefined;
  }
  const path = resolve(cwd, given);
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size === 0) {
      return undefined;
    }
    await access(path, constants.R_OK);
    return path;
  } catch {
    return undefined;
  }
}

/**
 * Whether the machine that `connection` reaches holds the pairing the Hub has for `node` now, in the
 * state folder of the Agent of `account`. An SSH route can lead to a machine that was replaced.
 */
export async function provesPairing(
  database: Database,
  node: NodeIdentity,
  connection: SshConnection,
  account: string,
): Promise<boolean> {
  const managed = await connection.executor(connection.copy === 'login' ? 'login' : { account });
  const challenge = randomBytes(32).toString('hex');
  const proof = await managed.pairingProof?.(agentPaths(managed).state, challenge);
  const current = nodeCredentials(database).pairingHashes(node);
  return current !== undefined && proof === pairingProof(challenge, node, current);
}

/** A new OpenSSH master, checked against the approved pins and this pairing. */
export function recoveryLogin(context: Omit<AdministratorContext, 'keyFile' | 'signal'>): CheckSsh {
  const { database, knownHostsFile, connectionsFolder, builds, version } = context;
  return async (node, identity, signal) => {
    if (accessRoute(database, node)) {
      if (!identity) {
        throw new Error('Supply the operator SSH identity.');
      }
      await verifyAdministrator({ ...context, keyFile: identity, signal }, node);
      return;
    }
    const route = sshRoutes(database).get(node);
    if (!route?.managedAccount) {
      throw new Error('Missing adopted account.');
    }
    const { account, address, managedAccount, port } = route;
    const hostKeys = pinnedKeys(
      await readKnownHosts(knownHostsFile),
      knownHostsName(address, port),
    );
    if (!hostKeys.length) {
      throw new Error('Missing adopted host keys.');
    }
    // Never create a key or a first-contact pin during recovery.
    const connection = await context.connect(
      { hostKeys, identity: address, port },
      { account, keyFile: join(dirname(knownHostsFile), 'id_ed25519') },
      {
        build: (target) => builds.present('agent', target),
        copy: account === managedAccount ? 'login' : 'root',
        folder: join(connectionsFolder, randomUUID()),
        knownHostsFile,
        signal,
        version,
      },
    );
    try {
      if (!(await provesPairing(database, node, connection, managedAccount))) {
        throw new Error('The adopted account did not prove the current pairing.');
      }
    } finally {
      await connection.close();
    }
  };
}
