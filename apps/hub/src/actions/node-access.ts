import { dirname, join, resolve } from 'node:path';

import { EX_UNAVAILABLE, FatalError } from '@loomcli/core';
import type { ActionHandler } from '@loomcli/core';

import Package from '../../package.json' with { type: 'json' };
import { manageAccess } from '../access/access.js';
import { readRecipe } from '../access/recipe.js';
import { readDeclarationFile } from '../adoption/file.js';
import type { nodeAccessCommand } from '../commands/node-access.js';
import { openExistingDatabase } from '../database/open.js';
import { sshConnect } from '../ssh/connect.js';
import { buildsFolderFrom, hubBuilds } from '../update/builds.js';
import { databasePathFrom } from './serve.js';

class UnconfirmedAccessError extends FatalError {
  static override readonly code = 'access-unconfirmed';
  static override readonly exitCode = EX_UNAVAILABLE;
  constructor(message: string) {
    super(message);
    this.name = 'UnconfirmedAccessError';
  }
}

export const accessForNodes: ActionHandler<typeof nodeAccessCommand> = async ({
  host,
  options,
  out,
  signal,
}) => {
  const recipe = await readDeclarationFile(resolve(host.cwd, options.recipe), readRecipe);
  const databasePath = databasePathFrom(host, options.database);
  const sshFolder = join(dirname(databasePath), 'ssh');
  const database = openExistingDatabase(databasePath);
  try {
    const result = await manageAccess(
      {
        builds: hubBuilds(buildsFolderFrom(host, options.builds, databasePath), Package.version),
        connect: sshConnect(host),
        connectionsFolder: join(sshFolder, 'c'),
        database,
        host,
        keyFile: resolve(host.cwd, options['identity-file']),
        knownHostsFile: join(sshFolder, 'known_hosts'),
        now: () => new Date().toISOString(),
        signal,
        version: Package.version,
      },
      recipe,
      options.approve?.length
        ? { digests: options.approve, lastKey: options['approve-last-key'] }
        : undefined,
    );
    await out.results(result);
    if (result.servers.some((server) => server.status === 'unconfirmed')) {
      throw new UnconfirmedAccessError(
        'Review every unconfirmed Node and plan again before retrying.',
      );
    }
  } finally {
    database.close();
  }
};
