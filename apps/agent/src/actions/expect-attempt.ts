import type { ActionHandler } from '@loomcli/core';

import type { expectAttemptCommand } from '../commands/expect-attempt.js';

/**
 * Records the attempt the next start is to complete, for the reinstall of ADR-0040 step 2. The Hub
 * runs it as the managed account, never as root, with the binary it has just installed, after the
 * service is stopped and before it is started again. So the command is always at the Hub's own
 * version and is not part of the update call's frozen shape.
 *
 * It refuses root as `serve` does, resolves the state folder as the installed unit names it in
 * `HANDSPIKE_AGENT_STATE` (or `--state`), checks and locks the folder as `serve` does, so it fails at
 * once with `StateFolderLockedError` when the Agent is still running, and writes `expected` to the
 * update record with the binary's own version. The started Agent then completes the attempt in
 * `settleAtStart` when the Agent and the installed CLI are at that version, and reports promptly.
 */
export const expectAttempt: ActionHandler<typeof expectAttemptCommand> = () => {
  throw new Error('not implemented');
};
