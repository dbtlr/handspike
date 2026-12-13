import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { machineLockName } from '../adoption/adopt.js';
import type { AdoptionRecord } from '../adoption/adopt.js';
import { readDeclaration } from '../adoption/declaration.js';
import { readDeclarationFile } from '../adoption/file.js';
import { nodeCredentials } from '../database/credentials.js';
import { openDatabase } from '../database/open.js';
import { adoptionState, reportUnderPairing } from './adopt.js';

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
  const refused = readDeclarationFile(file, readDeclaration);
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

/** A completed adoption run of node-a, whose Agent starts now or at the next login. */
function completedRun(startsAtNextLogin: boolean, status = 'completed'): AdoptionRecord {
  return {
    endedAt: '2026-12-02T12:00:05.000Z',
    node: nodeA,
    operations: [
      {
        account: 'user',
        attended: false,
        barrier: false,
        detail: status === 'completed' ? 'installed' : 'launchctl refused',
        formula: 'agent.service',
        formulaVersion: 1,
        login: 'hub',
        operation: 'agent.service:user',
        requires: [],
        status,
      },
    ],
    run: '5d1c1b7e-4f6e-4a43-9a6c-1f1d2d3e4f50',
    startedAt: '2026-12-02T12:00:00.000Z',
    startsAtNextLogin,
  } as unknown as AdoptionRecord;
}

test('an Agent that starts at the next login is paired, awaiting its first report, at once and not a Node yet; its first report then makes it one', async () => {
  const database = openDatabase(join(makeScratchDirectory('adopt-awaiting-'), 'hub.db'));
  nodeCredentials(database).pair(nodeA, '2026-12-02T12:00:01.000Z');
  const started = Date.now();
  expect(await adoptionState(database, completedRun(true), 60_000)).toEqual({
    kind: 'awaiting-first-report',
  });
  expect(Date.now() - started).toBeLessThan(2000);
  // The account logs in to its desktop: launchd starts the Agent, which reports under its pairing.
  heard(database, '2026-12-02T12:30:00.000Z');
  expect(await adoptionState(database, completedRun(true), 0)).toEqual({
    at: '2026-12-02T12:30:00.000Z',
    kind: 'reported',
  });
  database.close();
});

test('an operation that failed is a failure, not a deferred start, and a started Agent that never reports is one too', async () => {
  const database = openDatabase(join(makeScratchDirectory('adopt-failed-'), 'hub.db'));
  nodeCredentials(database).pair(nodeA, '2026-12-02T12:00:01.000Z');
  expect(await adoptionState(database, completedRun(true, 'failed'), 0)).toEqual({
    detail: 'launchctl refused',
    kind: 'failed',
    operation: 'agent.service:user',
  });
  expect(await adoptionState(database, completedRun(false), 0)).toEqual({ kind: 'no-report' });
  database.close();
});
