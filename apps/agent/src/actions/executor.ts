import { localExecutor } from '@handspike/engine/executor/local.js';
import { linesOf } from '@handspike/engine/executor/remote/lines.js';
import { serveExecutor, UnreadableCallError } from '@handspike/engine/executor/remote/server.js';
import { FatalError } from '@loomcli/core';
import type { ActionHandler } from '@loomcli/core';

import Package from '../../package.json' with { type: 'json' };
import type { executorCommand } from '../commands/executor.js';

/**
 * The executor session ended on a line that is not a call of the protocol. The message never
 * shows the line, which may be a password meant for sudo (ADR-0045).
 */
export class ExecutorSessionError extends FatalError {
  static override readonly code = 'executor-session';

  constructor() {
    super(
      'The executor session ended on a line that is not a call of the executor protocol. The line is not shown, since it may be a password.',
    );
    this.name = 'ExecutorSessionError';
  }
}

/**
 * Serves the local executor of the account the command runs as, over the remote executor protocol
 * (ADR-0045): calls on stdin, one per line, and `hello` and the answers on stdout, which carries
 * nothing else. The Hub starts it over SSH, as the login account, through `sudo -u`, or through
 * `sudo`. Only an explicit pairing proof asks it to inspect the managed
 * account's pairing locally. The answer contains only a challenge digest or null.
 *
 * When stdin ends, the programs the executor started are ended, as cancelling a run ends them,
 * every pending call is answered, and the command exits 0. A cancelled run of the command itself
 * ends them too. A line that is not a call fails with `ExecutorSessionError`.
 */
export const serveExecutorSession: ActionHandler<typeof executorCommand> = async ({
  host,
  signal,
  stdin,
}) => {
  try {
    await serveExecutor({
      executor: (ended) => localExecutor(host, AbortSignal.any([ended, signal])),
      input: linesOf(stdin.stream()),
      send: (line) => {
        host.stdout.write(`${line}\n`);
      },
      version: Package.version,
    });
  } catch (error) {
    if (error instanceof UnreadableCallError) {
      throw new ExecutorSessionError();
    }
    throw error;
  }
};
