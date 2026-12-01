import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { authorizationHeader } from '@handspike/api/credential.js';
import { newInstanceIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import { agentStatusSchema, hubStatusSchema } from '@handspike/api/status.js';
import { versionHeader } from '@handspike/api/version.js';
import { hub } from '@handspike/hub/src/application.ts';
import { authenticateWith, credentialStore } from '@handspike/hub/src/database/credentials.ts';
import { hubCredentials } from '@handspike/hub/src/database/hub-credentials.ts';
import { openDatabase } from '@handspike/hub/src/database/open.ts';
import { hubApp } from '@handspike/hub/src/http/app.ts';
import {
  defaultCliCredentialPath,
  readCliCredentialFile,
} from '@handspike/service/cli-credential.js';
import { makeScratchDirectory } from '@handspike/service/scratch-directory.js';
import { mockProcess } from '@loomcli/testing';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { agent } from '../application.js';
import { agentApp } from '../http/app.js';
import { pairingOf, readCredentials } from '../state/credentials.js';
import { agentStatePaths } from '../state/folder.js';

// The Hub's `node pair` output piped, in this process, into the Agent's `pair`, as pairing over SSH
// pipes it (ADR-0042), then each side checking the credential the other presents.

const uid = process.getuid?.() ?? 0;
let scratch = '';

beforeEach(() => {
  scratch = makeScratchDirectory();
});

afterEach(() => {
  rmSync(scratch, { recursive: true });
});

test('a bundle the Hub writes pairs an Agent that accepts the Hub, and a CLI the Hub accepts', async () => {
  const database = join(scratch, 'hub.db');
  const home = join(scratch, 'home');
  const state = join(scratch, 'state');
  const version = '0.5.2';

  const hubRun = mockProcess({
    argv: ['node', 'pair', 'node-a', '--database', database],
    env: { HANDSPIKE_HUB_URL: 'http://hub.example.com:7420' },
  });
  expect(await hub.run({ process: hubRun })).toBe(0);

  const agentRun = mockProcess({
    argv: ['pair', '--state', state],
    env: { HOME: home },
    platform: 'linux',
    stdin: hubRun.stdout.text,
    uid,
  });
  expect(await agent.run({ process: agentRun })).toBe(0);

  const opened = openDatabase(database);
  try {
    const hubCredential = hubCredentials(opened).get(nodeIdentitySchema.parse('node-a'));
    expect(hubCredential).toBeDefined();
    for (const text of [hubRun.stderr.text, agentRun.stderr.text]) {
      expect(text).not.toContain('hs_');
    }

    const agentSide = agentApp({
      instance: newInstanceIdentity(),
      pairing: pairingOf(readCredentials(agentStatePaths(state).credentials)),
      readiness: () => undefined,
      version,
    });
    const agentAnswer = await agentSide.request('/api/v1/status', {
      headers: {
        Authorization: authorizationHeader(hubCredential ?? ''),
        [versionHeader]: `hub/${version}`,
      },
    });
    expect(agentAnswer.status).toBe(200);
    expect(agentStatusSchema.parse(await agentAnswer.json()).node).toBe('node-a');

    const cli = readCliCredentialFile(defaultCliCredentialPath({ HOME: home }));
    expect(cli).toMatchObject({ hub: 'http://hub.example.com:7420', node: 'node-a' });
    const hubSide = hubApp({
      authenticate: authenticateWith(credentialStore(opened)),
      readiness: () => undefined,
      version,
    });
    const hubAnswer = await hubSide.request('/api/v1/status', {
      headers: {
        Authorization: authorizationHeader(cli?.credential ?? ''),
        [versionHeader]: `cli/${version}`,
      },
    });
    expect(hubAnswer.status).toBe(200);
    expect(hubStatusSchema.parse(await hubAnswer.json()).caller).toEqual({
      kind: 'cli',
      node: 'node-a',
    });
  } finally {
    opened.close();
  }
});
