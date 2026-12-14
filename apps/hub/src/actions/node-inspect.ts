import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';

import type { ActionHandler } from '@loomcli/core';

import { readInspectionDeclaration } from '../adoption/declaration.js';
import { readBootstrapPassword, readDeclarationFile } from '../adoption/file.js';
import type { nodeInspectCommand } from '../commands/node-inspect.js';
import { inspectOverSsh } from '../ssh/transport.js';
import { databasePathFrom } from './serve.js';

export const inspectNode: ActionHandler<typeof nodeInspectCommand> = async ({
  host,
  options,
  out,
  signal,
  stdin,
}) => {
  const password = await readBootstrapPassword(stdin);
  const declaration = await readDeclarationFile(resolve(host.cwd, options.declaration), (value) =>
    readInspectionDeclaration(value, password),
  );
  const sshFolder = join(dirname(databasePathFrom(host, options.database)), 'ssh');
  const inventory = await inspectOverSsh(
    host,
    {
      hostKeys: declaration.hostKeys,
      identity: declaration.address,
      port: declaration.port,
    },
    declaration.bootstrap,
    {
      folder: join(sshFolder, 'c', randomUUID()),
      knownHostsFile: join(sshFolder, 'known_hosts'),
      signal,
    },
    declaration.needsFacts ?? [],
  );
  await out.results(inventory);
};
