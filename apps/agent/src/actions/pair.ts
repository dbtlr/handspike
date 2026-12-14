import { readPairingBundle } from '@handspike/api/pairing-bundle.js';
import { defaultCliCredentialPath } from '@handspike/service/cli-credential.js';
import { removeFileDurably } from '@handspike/service/durable.js';
import { EX_DATAERR, FatalError } from '@loomcli/core';
import type { ActionHandler } from '@loomcli/core';

import type { pairCommand } from '../commands/pair.js';
import { writeCliCredentialFile } from '../state/cli-credential.js';
import { readCredentials, withPairing, writeCredentials } from '../state/credentials.js';
import { stateFolderFrom } from '../state/folder.js';
import { runningAccount, statePlatform, takeStateFolder } from './serve.js';

/**
 * The pairing bundle on stdin cannot be read. The message names the field, never a value, since a
 * value may be a credential.
 */
export class PairingBundleError extends FatalError {
  static override readonly code = 'pairing-bundle-invalid';
  static override readonly exitCode = EX_DATAERR;

  constructor(problem: string) {
    super(`${problem} Pipe the bundle the Hub's node pair command wrote, unchanged.`);
    this.name = 'PairingBundleError';
  }
}

/**
 * Takes the Node's part of its credentials from the pairing bundle (ADR-0042). The Hub runs it over
 * SSH as the managed account, never as root, with the Agent binary at its own version, while the
 * Agent is stopped, and pipes the bundle to it, so no credential shows in a process list.
 *
 * 1. Refuses root, as `serve` does.
 * 2. Reads the bundle from stdin, and fails with `PairingBundleError` naming the first field that is
 *    missing or not valid, before anything is touched.
 * 3. Resolves the CLI's credential file in `.local/state/handspike` under the account's home,
 *    whatever `XDG_STATE_HOME` says, so an account without `HOME` fails before anything is touched.
 * 4. Resolves the state folder as `expect-attempt` does, from `--state` or the installed unit, and
 *    checks and locks it as `serve` does, so it fails at once with `StateFolderLockedError` while
 *    the Agent runs.
 * 5. Drops the capture scope and the check-in interval the Agent keeps, which the old pairing's Hub
 *    gave (ADR-0043), so the Agent captures with the default scope and runs at its service
 *    command's interval until the new pairing's Hub names its own. It drops them before it writes
 *    the pairing, so a pairing stopped part way never keeps them.
 * 6. Writes the Agent's credential store: the Node, the Hub's origin, the Agent credential, and the
 *    hash of the Hub credential, keeping every other key as it read it.
 * 7. Writes the CLI's credential file, mode 0600: the Node, the Hub's origin, and the CLI credential.
 *
 * The Agent takes the new pairing at its next start. The message names the Node and the Hub's
 * origin, never a credential.
 */
export const pairAgent: ActionHandler<typeof pairCommand> = async ({
  host,
  options,
  out,
  stdin,
}) => {
  const uid = runningAccount(host);
  const read = readPairingBundle(await stdin.text());
  if ('problem' in read) {
    throw new PairingBundleError(read.problem);
  }
  const { bundle } = read;
  const cliCredentialPath = defaultCliCredentialPath(host.env);
  const folder = stateFolderFrom(host, options.state, 'installed-unit');
  const platform = statePlatform(host.platform);
  const { lock, paths } = await takeStateFolder({
    folder,
    platform,
    uid,
    warn: (message) => out.warn(message),
  });
  try {
    for (const given of [paths.captureScope, paths.checkInInterval]) {
      removeFileDurably(given, platform);
    }
    const store = withPairing(readCredentials(paths.credentials), {
      agentCredential: bundle.agentCredential,
      hubCredentialSha256: bundle.hubCredentialSha256,
      hubOrigin: bundle.hubOrigin,
      node: bundle.node,
    });
    writeCredentials(paths.credentials, store, platform);
    writeCliCredentialFile(
      cliCredentialPath,
      { credential: bundle.cliCredential, hub_origin: bundle.hubOrigin, node: bundle.node },
      { platform, uid, warn: (message) => out.warn(message) },
    );
  } finally {
    lock.release();
  }
  await out.info(
    `Paired this Node as ${bundle.node} with the Hub at ${bundle.hubOrigin}. The Agent takes the pairing when it next starts.`,
  );
};
