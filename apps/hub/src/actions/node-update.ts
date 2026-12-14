import { EX_TEMPFAIL, EX_UNAVAILABLE, FatalError } from '@loomcli/core';
import type { ActionHandler } from '@loomcli/core';

import Package from '../../package.json' with { type: 'json' };
import type { nodeUpdateCommand } from '../commands/node-update.js';
import { localHub } from '../local/client.js';
import { databasePathFrom } from './serve.js';

export type { NodeUpdateResult } from '../update/operator.js';

// `handspike-hub node update`: the operator's ask that ends step 3 (ADR-0040, ADR-0041), which the
// Hub serving the database runs on its own update runner (ADR-0054): step 1 with a new attempt,
// then step 2 when step 1 fails, under the Node's update lock. It answers once the steps end.

/** No step ran: the Node is not paired, has no Agent address, or its steps are under way. */
export class UpdateNotStartedError extends FatalError {
  static override readonly code = 'update-not-started';
  static override readonly exitCode = EX_TEMPFAIL;

  constructor(message: string) {
    super(message);
    this.name = 'UpdateNotStartedError';
  }
}

/** Both steps failed, so the Node waits for the operator again, or neither reached it. */
export class UpdateFailedError extends FatalError {
  static override readonly code = 'update-failed';
  static override readonly exitCode = EX_UNAVAILABLE;

  constructor(message: string) {
    super(message);
    this.name = 'UpdateFailedError';
  }
}

/**
 * Asks the serving Hub to bring the Node to its version, and writes the attempts the ask made and
 * where the Node stands. The run's signal stops only the wait: the steps go on in the serving Hub.
 */
export const updateNode: ActionHandler<typeof nodeUpdateCommand> = async ({
  args,
  host,
  options,
  out,
  signal,
}) => {
  const hub = localHub(databasePathFrom(host, options.database), Package.version);
  const answer = await hub.update(args.node, signal);
  if (answer.outcome === 'not-started') {
    throw new UpdateNotStartedError(answer.message);
  }
  await out.results(answer.result);
  if (answer.outcome === 'failed') {
    throw new UpdateFailedError(answer.message);
  }
  await out.info(answer.message);
};
