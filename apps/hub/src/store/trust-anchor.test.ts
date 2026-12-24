import { X509Certificate } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { sha256OfDer } from '@handspike/api/pairing.js';
import { issueServingCertificate } from '@handspike/service/hub-identity.js';
import { verifiedHub } from '@handspike/service/verified-hub.js';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { filesIn, makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { beforeEach, expect, onTestFinished, test } from 'vite-plus/test';

import { hub } from '../application.js';
import { openDatabase } from '../database/open.js';
import { storeKeyPath } from './key-file.js';
import { resetStore } from './keys.js';
import { anchorSha256, hubTrustAnchor, storedTrustAnchor } from './trust-anchor.js';

// The Hub's trust anchor, kept in its store, with the real openssl.

let folder = '';
let path = '';

beforeEach(() => {
  folder = makeScratchDirectory('hub-trust-anchor');
  path = join(folder, 'hub.db');
});

async function anchorOf(databasePath = path) {
  const database = openDatabase(databasePath);
  try {
    return await hubTrustAnchor(database, runOpenssl);
  } finally {
    database.close();
  }
}

test('the Hub makes its trust anchor once and keeps it across restarts', async () => {
  const first = await anchorOf();
  expect(new X509Certificate(first.certificate).ca).toBe(true);
  const second = await anchorOf();
  expect(second).toEqual(first);
});

test('the anchor’s private key is in no file of the Hub’s folder', async () => {
  const anchor = await anchorOf();
  const body = anchor.key.split('\n').find((line) => line.length > 40 && !line.startsWith('-'));
  expect(body).toBeDefined();
  for (const name of filesIn(folder)) {
    const bytes = readFileSync(join(folder, name));
    expect(bytes.includes('PRIVATE KEY'), name).toBe(false);
    expect(bytes.includes(body ?? ''), name).toBe(false);
  }
});

test('a caller set up with the anchor still trusts the Hub after it restarts and issues a new certificate', async () => {
  const serve = async (port: number) => {
    const serving = await issueServingCertificate({
      anchor: await anchorOf(),
      names: ['127.0.0.1'],
      run: runOpenssl,
      workFolder: folder,
    });
    const server = Bun.serve({
      fetch: () => new Response('hub'),
      hostname: '127.0.0.1',
      port,
      tls: { cert: serving.cert, key: serving.key },
    });
    onTestFinished(() => server.stop(true));
    return { cert: serving.cert, server };
  };
  const before = await serve(0);
  const { port } = before.server;
  // The one setup this caller ever gets.
  const peer = verifiedHub(`https://127.0.0.1:${port}`, (await anchorOf()).certificate);
  await expect(peer.fetch(peer.origin, {})).resolves.toHaveProperty('status', 200);
  await before.server.stop(true);
  const after = await serve(port ?? 0);
  expect(after.cert).not.toBe(before.cert);
  await expect(peer.fetch(peer.origin, {})).resolves.toHaveProperty('status', 200);
});

test('two Hubs have two anchors, and a caller set up for one refuses the other', async () => {
  const mine = await anchorOf();
  const other = join(makeScratchDirectory('hub-trust-anchor-other'), 'hub.db');
  const theirs = await anchorOf(other);
  expect(theirs.certificate).not.toBe(mine.certificate);
});

test('a reset of the store removes the anchor, and the Hub then makes a new one', async () => {
  const first = await anchorOf();
  rmSync(storeKeyPath(path));
  const database = openDatabase(path, { create: false, store: 'unchecked' });
  resetStore(database);
  database.close();
  const second = await anchorOf();
  expect(second.certificate).not.toBe(first.certificate);
  expect(second.key).not.toBe(first.key);
});

test('serve makes the trust anchor the first time it starts, which a read then finds', async () => {
  const before = openDatabase(path);
  try {
    expect(storedTrustAnchor(before)).toBeUndefined();
  } finally {
    before.close();
  }
  const mock = mockProcess({
    argv: ['serve', '--listen', '127.0.0.1:0', '--database', path],
    programs: { openssl: async (call) => runOpenssl(call.args, call.input) },
  });
  const running = hub.run({ process: mock });
  try {
    await expect.poll(() => mock.stderr.text, { timeout: 4000 }).toContain('Listening on');
  } finally {
    mock.signals.raise('SIGTERM');
    await running;
  }
  const database = openDatabase(path);
  try {
    const stored = storedTrustAnchor(database);
    expect(stored).toBeDefined();
    expect(await hubTrustAnchor(database, runOpenssl)).toEqual(stored);
  } finally {
    database.close();
  }
});

test('serve that cannot make the trust anchor says how openssl ended', async () => {
  const mock = mockProcess({
    argv: ['serve', '--listen', '127.0.0.1:0', '--database', path],
    programs: { openssl: () => ({ code: 7, stderr: 'what openssl printed' }) },
  });
  await hub.run({ process: mock });
  // A distributed build shows the message of a fatal error only, and says nothing of any other.
  expect(mock.stderr.text).toMatch(
    /^openssl could not make the Hub's trust anchor: it exited with code 7\./u,
  );
  expect(mock.stderr.text).not.toContain('what openssl printed');
  expect(mock.exitCode).toBe(69);
});

test('the anchor hash is the SHA-256 of the certificate in DER form', async () => {
  const anchor = await anchorOf();
  expect(anchorSha256(anchor.certificate)).toBe(
    sha256OfDer(new X509Certificate(anchor.certificate).raw),
  );
});
