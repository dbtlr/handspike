import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { readStatus } from '@handspike/service/operator.js';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { expect, test, onTestFinished } from 'vite-plus/test';

import { hub } from './application.js';
import { startHub } from './hub.js';

test('pair registers a private file on a running Hub and never overwrites it', async () => {
  const state = makeScratchDirectory('new-hub');
  const server = await startHub(state, '127.0.0.1:0', runOpenssl);
  onTestFinished(() => server.stop());
  expect(await readStatus(state)).toEqual([]);
  const pair = () => mockProcess({ argv: ['pair', 'node-a', '--state', state] });
  const proc = pair();
  expect(await hub.run({ process: proc }), proc.stderr.text).toBe(0);
  const file = join(state, 'pairings', 'node-a.json');
  expect(proc.stdout.text).toContain(file);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const first = readFileSync(file, 'utf8');
  expect(await readStatus(state)).toEqual([
    { lastSeen: null, node: 'node-a', status: 'unreported' },
  ]);
  expect(await hub.run({ process: pair() })).not.toBe(0);
  expect(readFileSync(file, 'utf8')).toBe(first);
}, 30000);

test('a foreign directory is untouched, and wildcard addresses cannot be paired', async () => {
  const state = makeScratchDirectory('other');
  writeFileSync(join(state, 'old.db'), 'existing');
  await expect(startHub(state, '127.0.0.1:0', runOpenssl)).rejects.toThrow(/empty/);
  expect(readdirSync(state)).toEqual(['old.db']);
  expect(readFileSync(join(state, 'old.db'), 'utf8')).toBe('existing');
});
test.each(['0.0.0.0:7420', '[::]:7420'])('refuses wildcard %s', async (listen) => {
  await expect(startHub(makeScratchDirectory('wildcard'), listen, runOpenssl)).rejects.toThrow(
    /concrete/,
  );
});

test('the original endpoint and a single running Hub own the directory', async () => {
  const state = makeScratchDirectory('lock');
  const server = await startHub(state, '127.0.0.1:0', runOpenssl);
  try {
    await expect(startHub(state, '127.0.0.1:0', runOpenssl)).rejects.toThrow(/running/u);
  } finally {
    await server.stop();
  }
  await expect(startHub(state, 'localhost:0', runOpenssl)).rejects.toThrow(/original/u);
});

test('a failed first certificate issue leaves an empty directory usable for retry', async () => {
  const state = makeScratchDirectory('first-start');
  await expect(
    startHub(state, '127.0.0.1:0', async () => ({ code: undefined, stderr: '', stdout: '' })),
  ).rejects.toThrow(/openssl/u);
  const server = await startHub(state, '127.0.0.1:0', runOpenssl);
  onTestFinished(() => server.stop());
  expect(await readStatus(state)).toEqual([]);
}, 30000);
