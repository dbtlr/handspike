import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';

import type { NodeIdentity } from '@handspike/api/identity.js';
import { resolvePath } from '@handspike/engine/executor/executor.js';
import type { Executor } from '@handspike/engine/executor/executor.js';
import { pairingProof } from '@handspike/engine/formulas/adoption/pairing.js';

import type { AdoptionContext } from '../adoption/adopt.js';
import {
  AccessPinError,
  accessRoute,
  checkAccessPins,
  fixedRouteMessage,
} from '../database/access-routes.js';
import { nodeCredentials } from '../database/credentials.js';
import { sshRoutes } from '../database/ssh-routes.js';
import { knownHostsName, pinnedKeys, readKnownHosts, sameKeys } from '../ssh/known-hosts.js';
import { targetSystem } from '../ssh/target.js';
import type { AccessSsh } from './recipe.js';

export type AdministratorContext = Pick<
  AdoptionContext,
  'database' | 'builds' | 'version' | 'connect' | 'connectionsFolder' | 'knownHostsFile'
> & {
  readonly keyFile: string;
  readonly signal: AbortSignal;
};

/** Only these fixed diagnostics may reach an operator. Never forward remote output. */
export class AccessHoldError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AccessHoldError';
  }
}

async function checkRoute(context: AdministratorContext, node: NodeIdentity, route: AccessSsh) {
  const { database, knownHostsFile } = context;
  const { address, port, host_keys: keys } = route;
  try {
    checkAccessPins(database, node, route);
  } catch (error) {
    throw new AccessHoldError(
      error instanceof AccessPinError ? error.message : 'Could not verify the approved SSH routes.',
    );
  }
  const held = accessRoute(database, node);
  if (
    held &&
    (held.administrator !== route.administrator || held.agent_state !== route.agent_state)
  ) {
    throw new AccessHoldError(fixedRouteMessage);
  }
  const adopted = sshRoutes(database);
  const knownHosts = await readKnownHosts(knownHostsFile);
  const pins = pinnedKeys(knownHosts, knownHostsName(address, port));
  const existing = adopted.get(node);
  if (
    (pins.length > 0 && !sameKeys(pins, keys)) ||
    (existing &&
      (!pins.length ||
        existing.address !== address ||
        existing.port !== port ||
        (existing.managedAccount !== undefined &&
          existing.managedAccount !== route.managed_account)))
  ) {
    throw new AccessHoldError(
      'Verify the SSH route, host keys and managed account against adoption before retrying.',
    );
  }
  for (const other of adopted.all()) {
    const otherPins = pinnedKeys(knownHosts, knownHostsName(other.address, other.port));
    if (
      other.node !== node &&
      ((other.address === address && other.port === port) ||
        otherPins.some((key) => keys.includes(key)))
    ) {
      throw new AccessHoldError(
        'Another Node uses this SSH route or host key. Check the adoption records.',
      );
    }
  }
}

export async function accountUid(executor: Executor, account: string) {
  const name = await executor.run('/usr/bin/id', ['-un']);
  const uid = await executor.run('/usr/bin/id', ['-u']);
  if (
    name?.code !== 0 ||
    name.stdout.trim() !== account ||
    uid?.code !== 0 ||
    !/^[1-9]\d*$/u.test(uid.stdout.trim())
  ) {
    throw new AccessHoldError(`Check the login name and non-root user ID for ${account}.`);
  }
  return uid.stdout.trim();
}

/** Each call uses a new OpenSSH master. Planning keeps any first-contact pin in its private folder. */
async function openAdministrator(
  context: AdministratorContext,
  node: NodeIdentity,
  route: AccessSsh,
) {
  const { database, signal } = context;
  await checkRoute(context, node, route);
  const credentials = nodeCredentials(database);
  const hashes = credentials.pairingHashes(node);
  if (!hashes) {
    throw new AccessHoldError('Verify the current pairing on the Hub before planning access.');
  }
  const folder = join(context.connectionsFolder, randomUUID());
  const connection = await context.connect(
    { hostKeys: route.host_keys, identity: route.address, port: route.port },
    { account: route.administrator, keyFile: context.keyFile },
    {
      build: (target) => context.builds.present('agent', target),
      copy: 'root',
      folder,
      knownHostsFile: join(folder, 'access_known_hosts'),
      signal,
      version: context.version,
    },
  );
  try {
    const login = await connection.executor('login');
    const administratorUid = await accountUid(login, route.administrator);
    // A harmless command alone may be permitted by a narrow rule. Require an actual root
    // executor as well as fresh, non-interactive sudo that ignores cached authentication.
    const sudo = await login.run('/usr/bin/sudo', [
      '-k',
      '-n',
      '-u',
      'root',
      '-H',
      '--',
      '/bin/sh',
      '-c',
      'exec /usr/bin/id -u',
    ]);
    const root = await connection.executor('root');
    const id = await root.run('/usr/bin/id', ['-u']);
    if (
      sudo?.code !== 0 ||
      sudo.stdout.trim() !== '0' ||
      id?.code !== 0 ||
      id.stdout.trim() !== '0'
    ) {
      throw new AccessHoldError(
        'Verify independent administrator SSH and non-interactive sudo to root.',
      );
    }
    const managed = await connection.executor({ account: route.managed_account });
    const managedUid = await accountUid(managed, route.managed_account);
    if (administratorUid === managedUid) {
      throw new AccessHoldError('Provide an administrator separate from the managed account.');
    }
    const checkPairing = async () => {
      const challenge = randomBytes(32).toString('hex');
      const proof = await managed.pairingProof?.(
        resolvePath(managed, route.agent_state),
        challenge,
      );
      const current = credentials.pairingHashes(node);
      signal.throwIfAborted();
      if (
        !current ||
        proof !== pairingProof(challenge, node, hashes) ||
        proof !== pairingProof(challenge, node, current)
      ) {
        throw new AccessHoldError(
          'Check the selected Node, managed account, Agent state folder and current pairing. Plan again.',
        );
      }
    };
    await checkPairing();
    const system =
      targetSystem(connection.target) === 'linux' ? ('linux' as const) : ('macos' as const);
    return { administratorUid, checkPairing, connection, hashes, managedUid, root, system };
  } catch (error) {
    await connection.close();
    throw error;
  }
}

export type Administrator = Awaited<ReturnType<typeof openAdministrator>>;

export async function withAdministrator<T>(
  context: AdministratorContext,
  node: NodeIdentity,
  route: AccessSsh,
  work: (admin: Administrator) => Promise<T>,
): Promise<T> {
  const admin = await openAdministrator(context, node, route);
  try {
    return await work(admin);
  } finally {
    await admin.connection.close();
  }
}

/** Verify an approved route with an operator-supplied identity, without reopening access work. */
export async function verifyAdministrator(
  context: AdministratorContext,
  node: NodeIdentity,
): Promise<void> {
  const route = accessRoute(context.database, node);
  if (!route) {
    throw new AccessHoldError('No approved operator SSH access route for this Node.');
  }
  const { connection } = await openAdministrator(context, node, route);
  await connection.close();
}
