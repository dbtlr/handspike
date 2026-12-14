import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { backUpDatabase, scanFolder, textsHolding } from '@handspike/testing/leaks.js';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { processHandle } from '@loomcli/core';
import { mockProcess } from '@loomcli/testing';
import { expect, test } from 'vite-plus/test';

import { machineLockName } from '../adoption/adopt.js';
import type { AdoptionRecord } from '../adoption/adopt.js';
import { readDeclaration } from '../adoption/declaration.js';
import { readDeclarationFile } from '../adoption/file.js';
import { hub } from '../application.js';
import { nodeCredentials } from '../database/credentials.js';
import { hubRunStore } from '../database/hub-runs.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { writeStandIns } from '../ssh/stand-ins.js';
import { hubTrustAnchor } from '../store/trust-anchor.js';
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
  pairForTest(database, nodeA, '2026-12-02T12:00:01.000Z');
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
  const refused = readDeclarationFile(file, (value) => readDeclaration(value, 'a password'));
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
  pairForTest(database, nodeA, '2026-12-02T12:00:01.000Z');
  setTimeout(() => {
    heard(database, '2026-12-02T12:00:02.000Z');
    pairForTest(database, nodeA, '2026-12-02T12:00:03.000Z');
  }, 50);
  expect(await reportUnderPairing(database, nodeA, 2_000)).toBeUndefined();
  database.close();
});

test('a pairing replaced at the same instant while it waits ends the wait without a report', async () => {
  const database = openDatabase(join(makeScratchDirectory('adopt-action-'), 'hub.db'));
  pairForTest(database, nodeA, '2026-12-02T12:00:01.000Z');
  setTimeout(() => {
    heard(database, '2026-12-02T12:00:02.000Z');
    pairForTest(database, nodeA, '2026-12-02T12:00:01.000Z');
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
  pairForTest(database, nodeA, '2026-12-02T12:00:01.000Z');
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
  pairForTest(database, nodeA, '2026-12-02T12:00:01.000Z');
  expect(await adoptionState(database, completedRun(true, 'failed'), 0)).toEqual({
    detail: 'launchctl refused',
    kind: 'failed',
    operation: 'agent.service:user',
  });
  expect(await adoptionState(database, completedRun(false), 0)).toEqual({ kind: 'no-report' });
  database.close();
});

// `node adopt` end to end, through the real askpass pipe and a stand-in `ssh` (HSPK-68): the
// bootstrap password stays out of what the command prints and out of every file the Hub keeps, its
// database, the database's log, a `VACUUM INTO` copy of it, and its SSH folder, when the machine
// refuses the password and when the machine writes the password back. The stand-in keeps the
// passwords it was offered, so the test tells that the password reached the machine.

const offered = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOfferedKeyOfTheStandInMachine0000000000';

async function adoptThroughStandIns(
  password: string,
  machine: { password: string; reply?: { code: number; stdout: string } },
  declared: Record<string, unknown> = {},
) {
  const cwd = makeScratchDirectory('adopt-command-');
  const answers = join(cwd, 'answers');
  await writeFile(answers, '');
  const ssh = writeStandIns(cwd, { answers, offeredKeys: [offered], ...machine }, process.execPath);
  await writeFile(
    join(cwd, 'machine.json'),
    JSON.stringify({
      account: 'user',
      address: 'node-a.example.com',
      bootstrap: { account: 'user' },
      host_keys: [offered],
      hub_url: 'https://hub.example.com:7420',
      node: 'node-a',
      system: 'linux',
      ...declared,
    }),
  );
  const state = join(cwd, 'state');
  const served = openDatabase(join(state, 'hub.db'));
  // A Hub that has served holds its trust anchor, which adoption needs before it starts.
  await hubTrustAnchor(served, runOpenssl);
  served.close();
  const mock = mockProcess({
    argv: [
      'node',
      'adopt',
      '--declaration',
      'machine.json',
      '--database',
      'state/hub.db',
      '--wait',
      '1',
    ],
    cwd,
    env: { PATH: `${ssh.bin}:/usr/bin:/bin` },
    stdin: `${password}\n`,
  });
  const code = await hub.run({
    process: { ...mock, spawn: (...args) => processHandle().spawn(...args) },
  });
  const database = openDatabase(join(state, 'hub.db'));
  try {
    backUpDatabase(database, join(state, 'backup.db'));
    const scan = scanFolder(state, password);
    expect(scan.scanned).toEqual(expect.arrayContaining(['backup.db', 'hub.db', 'hub.db-wal']));
    return {
      answers: await readFile(answers, 'utf8'),
      code,
      holding: scan.holding,
      printed: textsHolding([mock.stdout.text, mock.stderr.text], password),
      records: textsHolding([JSON.stringify(ssh.records())], password),
      runs: hubRunStore(database).list(nodeA),
      scanned: scan.scanned,
      stderr: mock.stderr.text,
      stdout: mock.stdout.text,
    };
  } finally {
    database.close();
  }
}

test('a bootstrap password the machine refuses stays out of what node adopt prints and keeps', async () => {
  const password = 'thistle beacon wanders east';
  const result = await adoptThroughStandIns(password, { password: 'pewter gable sleeps late' });
  expect(result.answers).toBe(`${password}\n`);
  expect(result.code).not.toBe(0);
  expect(result.runs).toHaveLength(1);
  expect(result.runs[0]?.operations[0]).toMatchObject({ status: 'failed' });
  expect(result.stdout).toContain('Permission denied');
  expect(result.scanned).toContain('ssh/id_ed25519');
  expect(result.printed).toEqual([]);
  expect(result.records).toEqual([]);
  expect(result.holding).toEqual([]);
});

test('a bootstrap password the machine writes back stays out of what node adopt prints and keeps', async () => {
  const password = 'granite sparrow hums slowly';
  const echo = `${password}\nsh: ${password}: command not found\n`;
  const result = await adoptThroughStandIns(password, {
    password,
    reply: { code: 127, stdout: echo },
  });
  expect(result.answers).toBe(`${password}\n`);
  expect(result.code).not.toBe(0);
  expect(result.runs).toHaveLength(1);
  expect(result.runs[0]?.operations[0]).toMatchObject({ status: 'failed' });
  // Every session the machine opens answers the echo, so the Hub read it where it read the target.
  expect(result.stdout).toContain('could not read the build target');
  expect(result.scanned).toContain('ssh/id_ed25519');
  expect(result.printed).toEqual([]);
  expect(result.records).toEqual([]);
  expect(result.holding).toEqual([]);
});

test('node adopt refuses a declaration that holds the bootstrap password, naming the field, before any login', async () => {
  const password = 'cobalt willow turns twice';
  const result = await adoptThroughStandIns(
    password,
    { password },
    { bootstrap: { account: 'user', password } },
  );
  expect(result.code).not.toBe(0);
  expect(result.runs).toEqual([]);
  expect(result.answers).toBe('');
  expect(result.stderr).toContain('bootstrap.password');
  expect(result.stderr).toContain('standard input');
  expect(result.printed).toEqual([]);
  expect(result.holding).toEqual([]);
});
