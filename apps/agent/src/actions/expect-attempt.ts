import type { ActionHandler } from '@loomcli/core';

import Package from '../../package.json' with { type: 'json' };
import type { expectAttemptCommand } from '../commands/expect-attempt.js';
import { stateFolderFrom } from '../state/folder.js';
import { expectAttempt as recordExpectedAttempt } from '../state/update-record.js';
import { runningAccount, statePlatform, takeStateFolder } from './serve.js';

/**
 * Records the attempt the next start is to complete, for the reinstall of ADR-0040 step 2. The Hub
 * runs it as the managed account, never as root, with the binary it has just installed, after the
 * service is stopped and before it is started again. So the command is always at the Hub's own
 * version and is not part of the update call's frozen shape.
 *
 * It refuses root as `serve` does, resolves the state folder as the installed unit names it in
 * `HANDSPIKE_AGENT_STATE` (or `--state`), checks and locks the folder as `serve` does, so it fails at
 * once with `StateFolderLockedError` when the Agent is still running, and writes `expected` to the
 * update record with the binary's own version. ADR-0041 has the started Agent complete the attempt
 * in `settleAtStart` when the Agent and the installed CLI are at that version, and report promptly.
 * Until the Agent can find the installed CLI (HSPK-67), it reads no CLI version, so its next start
 * discards the attempt instead, and the message says so.
 */
export const expectAttempt: ActionHandler<typeof expectAttemptCommand> = async ({
  args,
  host,
  options,
  out,
}) => {
  const uid = runningAccount(host);
  const folder = stateFolderFrom(host, options.state, 'installed-unit');
  const platform = statePlatform(host.platform);
  const { lock, paths } = await takeStateFolder({
    folder,
    platform,
    uid,
    warn: (message) => out.warn(message),
  });
  try {
    recordExpectedAttempt(
      paths.update,
      { attempt: args.attempt, version: Package.version },
      platform,
    );
  } finally {
    lock.release();
  }
  await out.info(
    `Recorded attempt ${args.attempt} at ${Package.version} in ${paths.folder}. The Agent cannot read the installed CLI's version yet, so its next start discards it rather than completing it.`,
  );
};
