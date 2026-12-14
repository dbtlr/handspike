import { expect, test } from 'vite-plus/test';

import { credentialHash, newCredential } from './credential.js';
import { readPairingBundle } from './pairing-bundle.js';

const bundle = {
  agent_credential: newCredential('agent'),
  cli_credential: newCredential('cli'),
  hub_credential_sha256: credentialHash(newCredential('hub')),
  hub_origin: 'http://hub.example.com:7420',
  node: 'node-a',
};

test('a bundle reads as its fields, ignoring a field it does not know', () => {
  expect(readPairingBundle(JSON.stringify({ ...bundle, later: true }))).toEqual({
    bundle: {
      agentCredential: bundle.agent_credential,
      cliCredential: bundle.cli_credential,
      hubCredentialSha256: bundle.hub_credential_sha256,
      hubOrigin: bundle.hub_origin,
      node: 'node-a',
    },
  });
});

test.each([
  ['not JSON', 'nope'],
  ['not an object', '[1]'],
  ['empty', ''],
])('a bundle that is %s is refused as a whole', (_why, text) => {
  expect(readPairingBundle(text)).toEqual({
    problem: 'The pairing bundle on standard input is not a JSON object.',
  });
});

test.each([
  ['node', 'Node-A'],
  ['hub_origin', 'http://hub.example.com/api'],
  ['agent_credential', bundle.cli_credential],
  ['cli_credential', bundle.agent_credential],
  ['hub_credential_sha256', newCredential('hub')],
  ['node', undefined],
])('a bad %s names the field and never the value', (field, value) => {
  const result = readPairingBundle(JSON.stringify({ ...bundle, [field]: value }));
  expect(result).toEqual({
    problem: `The pairing bundle on standard input has no valid ${field}.`,
  });
  if (typeof value === 'string') {
    expect(JSON.stringify(result)).not.toContain(value);
  }
});
