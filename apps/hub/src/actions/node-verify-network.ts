import { resolve } from 'node:path';

import { FatalError, EX_UNAVAILABLE } from '@loomcli/core';
import type { ActionHandler } from '@loomcli/core';

import Package from '../../package.json' with { type: 'json' };
import type { verifyNetworkCommand } from '../commands/node-verify-network.js';
import { localHub } from '../local/client.js';
import { databasePathFrom } from './serve.js';

class NetworkHeldError extends FatalError {
  static override readonly code = 'network-held';
  static override readonly exitCode = EX_UNAVAILABLE;
  constructor(message: string) {
    super(message);
    this.name = 'NetworkHeldError';
  }
}

export const verifyNetwork: ActionHandler<typeof verifyNetworkCommand> = async ({
  args,
  host,
  options,
  out,
  signal,
}) => {
  const hub = localHub(databasePathFrom(host, options.database), Package.version);
  const result = await hub.verify(
    args.node,
    options['identity-file'] ? resolve(host.cwd, options['identity-file']) : undefined,
    signal,
  );
  await out.results(result);
  if (result.outcome === 'held') {
    throw new NetworkHeldError(result.detail);
  }
  await out.info(result.detail);
};
