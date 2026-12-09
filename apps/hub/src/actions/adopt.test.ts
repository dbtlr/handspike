import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { machineLockName } from '../adoption/adopt.js';
import { nodeCredentials } from '../database/credentials.js';
import { openDatabase } from '../database/open.js';
import { readDeclarationFile, reportUnderPairing } from './adopt.js';

// How `node adopt` tells that the Agent reports: a report the Hub heard under the pairing it holds.

const nodeA = nodeIdentitySchema.parse('node-a');

function heard(database: ReturnType<typeof openDatabase>, at: string): void {
  database.run(
    `INSERT INTO node_report (node, heard_at, instance, agent_version, interval_seconds, formulas, completed_attempts)
     VALUES ('node-a', ?, '0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d', '0.0.0', 900, '[]', '[]')
     ON CONFLICT (node) DO UPDATE SET heard_at = excluded.heard_at`,
    [at],
  );
}

test('only a report heard since the current pairing counts', async () => {
  const database = openDatabase(join(makeScratchDirectory('adopt-action-'), 'hub.db'));
  expect(await reportUnderPairing(database, nodeA, 0)).toBeUndefined();
  heard(database, '2026-12-02T12:00:00.000Z');
  nodeCredentials(database).pair(nodeA, '2026-12-02T12:00:01.000Z');
  expect(await reportUnderPairing(database, nodeA, 0)).toBeUndefined();
  heard(database, '2026-12-02T12:00:02.000Z');
  expect(await reportUnderPairing(database, nodeA, 0)).toBe('2026-12-02T12:00:02.000Z');
  nodeCredentials(database).revoke(nodeA, '2026-12-02T12:00:03.000Z');
  expect(await reportUnderPairing(database, nodeA, 0)).toBeUndefined();
  database.close();
});

test('a declaration that is not valid JSON is refused without quoting its text', async () => {
  const file = join(makeScratchDirectory('adopt-declaration-'), 'node-a.json');
  await writeFile(file, '{"bootstrap": {"password": "s3cret-passw0rd" ');
  const refused = readDeclarationFile(file);
  await expect(refused).rejects.toThrow('is not valid JSON');
  await expect(refused).rejects.not.toThrow('s3cret');
});

test('a machine’s lock file is one per address and port, short for any address, and never a Node’s', () => {
  expect(machineLockName('192.0.2.10', 22)).toMatch(/^machine@[0-9a-f]{64}\.lock$/u);
  expect(machineLockName('192.0.2.10', 22)).toBe(machineLockName('192.0.2.10', 22));
  expect(machineLockName('192.0.2.10', 22)).not.toBe(machineLockName('192.0.2.10', 2222));
  expect(machineLockName('node-a', 22)).not.toBe('node-a.lock');
  const longest = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(61)].join('.');
  expect(machineLockName(longest, 65_535).length).toBeLessThan(255);
});

test('a pairing replaced while it waits ends the wait without a report', async () => {
  const database = openDatabase(join(makeScratchDirectory('adopt-action-'), 'hub.db'));
  const credentials = nodeCredentials(database);
  credentials.pair(nodeA, '2026-12-02T12:00:01.000Z');
  setTimeout(() => {
    heard(database, '2026-12-02T12:00:02.000Z');
    credentials.pair(nodeA, '2026-12-02T12:00:03.000Z');
  }, 50);
  expect(await reportUnderPairing(database, nodeA, 2_000)).toBeUndefined();
  database.close();
});

test('a pairing replaced at the same instant while it waits ends the wait without a report', async () => {
  const database = openDatabase(join(makeScratchDirectory('adopt-action-'), 'hub.db'));
  const credentials = nodeCredentials(database);
  credentials.pair(nodeA, '2026-12-02T12:00:01.000Z');
  setTimeout(() => {
    heard(database, '2026-12-02T12:00:02.000Z');
    credentials.pair(nodeA, '2026-12-02T12:00:01.000Z');
  }, 50);
  expect(await reportUnderPairing(database, nodeA, 2_000)).toBeUndefined();
  database.close();
});
