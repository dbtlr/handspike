import { X509Certificate } from 'node:crypto';
import { join } from 'node:path';

import { credentialHash, parseCredential } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { pairingSignature, readPairingCode, sha256OfDer } from '@handspike/api/pairing.js';
import { pairingRequestPath, pairingRequestsPath } from '@handspike/api/paths.js';
import { versionHeader } from '@handspike/api/version.js';
import { backUpDatabase, scanFolder, textsHolding } from '@handspike/testing/leaks.js';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { expect, onTestFinished, test } from 'vite-plus/test';

import Package from '../../package.json' with { type: 'json' };
import { hub } from '../application.js';
import { hubApp } from '../http/app.js';
import { hubTrustAnchor } from '../store/trust-anchor.js';
import { authenticateWith, nodeCredentials } from './credentials.js';
import { hubCredentials } from './hub-credentials.js';
import { openDatabase } from './open.js';
import { pairingRequests } from './pairing-requests.js';
import { reportRecorder } from './reports.js';

// No credential and no pairing code comes to rest in what the Hub keeps (ADR-0053): the pairing
// exchange is run through the Hub's own routes and its `node approve`, and then the database file,
// its write-ahead log and a backup of it are searched for each secret.

// Values of the required form and nothing more: a prefix and 43 base64url characters that no
// generator would make, and a code of plain symbols, so only the Hub's own handling keeps them out.
const agentCredential = `hs_agent_${'SyntheticAgentValueForTheLeakScan'.padEnd(43, 'A')}`;
const cliCredential = `hs_cli_${'SyntheticCliValueForTheLeakScanXY'.padEnd(43, 'B')}`;
const code = readPairingCode('ZZZZ-YYYY-XXXX-WWWW');

test('the synthetic values have only the required form', () => {
  expect(parseCredential(agentCredential)).toBe('agent');
  expect(parseCredential(cliCredential)).toBe('cli');
  expect(code).toBeDefined();
});

test('no credential and no pairing code rests in the database, its log, or a backup', async () => {
  if (code === undefined) {
    throw new Error('The synthetic code is not a code.');
  }
  const folder = makeScratchDirectory('hub-pairing-leaks');
  const path = join(folder, 'hub.db');
  const database = openDatabase(path);
  onTestFinished(() => database.close());
  const anchor = await hubTrustAnchor(database, runOpenssl);
  const node = nodeIdentitySchema.parse('node-a');
  const signed = {
    agentCredentialSha256: credentialHash(agentCredential),
    anchorSha256: sha256OfDer(new X509Certificate(anchor.certificate).raw),
    cliCredentialSha256: credentialHash(cliCredential),
    node,
  };
  const signature = pairingSignature(code, signed);
  const app = hubApp({
    authenticate: authenticateWith(nodeCredentials(database)),
    pairing: {
      anchor: anchor.certificate,
      now: () => new Date().toISOString(),
      requests: pairingRequests(database),
    },
    readiness: () => undefined,
    recordReport: reportRecorder(database, () => new Date().toISOString()),
    version: Package.version,
  });
  const headers = {
    'Content-Type': 'application/json',
    [versionHeader]: `agent/${Package.version}`,
  };
  const posted = await app.request(pairingRequestsPath, {
    body: JSON.stringify({
      agent_credential_sha256: signed.agentCredentialSha256,
      cli_credential_sha256: signed.cliCredentialSha256,
      node,
      signature,
    }),
    headers,
    method: 'POST',
  });
  expect(posted.status).toBe(200);

  const approve = mockProcess({
    argv: ['node', 'approve', 'node-a', '--code', code, '--database', path],
  });
  expect(await hub.run({ process: approve })).toBe(0);
  const read = await app.request(pairingRequestPath(signature), { headers });
  expect(await read.json()).toMatchObject({ state: 'approved' });

  const hubCredential = hubCredentials(database).get(node);
  if (hubCredential === undefined) {
    throw new Error('The approval made no Hub credential.');
  }
  backUpDatabase(database, join(folder, 'backup.db'));
  const answers = [approve.stdout.text, approve.stderr.text];
  for (const secret of [
    agentCredential,
    cliCredential,
    hubCredential,
    code,
    code.replaceAll('-', ''),
  ]) {
    const scan = scanFolder(folder, secret);
    expect(scan.scanned).toEqual(expect.arrayContaining(['backup.db', 'hub.db', 'hub.db-wal']));
    expect(scan.holding).toEqual([]);
    expect(textsHolding(answers, secret)).toEqual([]);
  }
});
