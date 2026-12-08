import { hubClient } from '@handspike/api/hub-client.js';
import {
  defaultCliCredentialPath,
  readCliCredentialFile,
} from '@handspike/service/cli-credential.js';
import type { Opener } from '@loomcli/core';

import Package from '../../package.json' with { type: 'json' };
import { NotPairedError } from './session.js';
import type { hubSession } from './session.js';

/**
 * Reads the CLI's credential file, `.local/state/handspike/credential.json` under the home folder,
 * and opens a client that sends the CLI's requests to the Hub origin it names, with the credential
 * it holds and this CLI's version. A missing or invalid file fails with `NotPairedError`.
 */
const openHubSession: Opener<typeof hubSession> = ({ host, invokedBy }) => {
  const path = defaultCliCredentialPath(host.env);
  const file = readCliCredentialFile(path);
  if (file === undefined) {
    throw new NotPairedError(path);
  }
  return {
    client: hubClient({
      credential: file.credential,
      origin: file.hub_origin,
      version: Package.version,
    }),
    invokedBy,
    node: file.node,
    origin: file.hub_origin,
  };
};

export default openHubSession;
