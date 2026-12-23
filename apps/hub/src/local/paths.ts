import { dirname, join } from 'node:path';

import type { NodeIdentity } from '@handspike/api/identity.js';

import { pushLockFolder } from '../apply/push-lock.js';

// Where the serving Hub's local socket sits, and the paths it serves. The socket is
// internal to the Hub: a Hub command and the serving Hub of the same build are its only callers, so
// its paths are not among the API's.

/**
 * The folder of the serving Hub's lock and local socket: `serve`, beside the push locks in the
 * folder of the database, which must exist. A command and the service that reach the database
 * through different symbolic links find the same folder.
 */
export const serveFolder = (databasePath: string): string =>
  join(dirname(pushLockFolder(databasePath)), 'serve');

/** The lock a serving Hub holds in its folder, so one Hub serves a database. */
export const serveLockFile = (folder: string): string => join(folder, 'serve.lock');

/** The local socket a serving Hub listens on in its folder. */
export const serveSocketFile = (folder: string): string => join(folder, 'hub.sock');

/** The work a Hub command hands the serving Hub for a Node. */
export type LocalWork = 'plan' | 'apply' | 'update' | 'inventory' | 'verify-network';

/** The route of each work, with the Node as its `node` parameter. */
export const localRoute = (work: LocalWork): string => `/nodes/:node/${work}`;

/** The route that starts a run of the procedure its `procedure` parameter names. */
export const localProcedureRoute = '/procedures/:procedure/run';

/** The route that starts a rollback of its latest attempt. */
export const localRollbackRoute = '/procedures/:procedure/rollback';

export const localProcedurePath = (procedure: string, route: string): string =>
  route.replace(':procedure', procedure);

/** The path of `work` for `node`. */
export const localPath = (node: NodeIdentity, work: LocalWork): string => `/nodes/${node}/${work}`;
