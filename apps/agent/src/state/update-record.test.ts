import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { attemptIdentitySchema } from '@handspike/api/identity.js';
import type { AttemptIdentity } from '@handspike/api/identity.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import type { Child, ChildExit, Host } from '@loomcli/core';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import type { AgentStatePaths } from './folder.js';
import { prepareStateFolder } from './folder.js';
import {
  completeAttempt,
  completedAttemptsKept,
  discardExpected,
  expectAttempt,
  queryVersion,
  readUpdateRecord,
  settleAtStart,
} from './update-record.js';

const uid = process.getuid?.() ?? 0;
const platform = process.platform;
let scratch = '';
let paths: AgentStatePaths;

const attempt = (): AttemptIdentity => attemptIdentitySchema.parse(crypto.randomUUID());

beforeEach(() => {
  scratch = makeScratchDirectory('agent-update-record');
  paths = prepareStateFolder(join(scratch, 'state'), uid, platform, () => {});
});

afterEach(() => {
  chmodSync(paths.folder, 0o700);
});

test('the record keeps the 8 most recent completed attempts, as ADR-0041 fixes', () => {
  expect(completedAttemptsKept).toBe(8);
});

test('a missing record reads as no expected attempt and none completed', () => {
  expect(readUpdateRecord(paths.update)).toEqual({ completed: [] });
});

test('expecting an attempt keeps the completed ones', () => {
  const done = attempt();
  completeAttempt(paths.update, done, platform);
  const next = attempt();
  expectAttempt(paths.update, { attempt: next, version: '1.2.0' }, platform);
  expect(readUpdateRecord(paths.update)).toEqual({
    completed: [done],
    expected: { attempt: next, version: '1.2.0' },
  });
});

test('completing an attempt puts it first and removes the expected one', () => {
  const first = attempt();
  const second = attempt();
  expectAttempt(paths.update, { attempt: second, version: '1.2.0' }, platform);
  completeAttempt(paths.update, first, platform);
  completeAttempt(paths.update, second, platform);
  expect(readUpdateRecord(paths.update)).toEqual({ completed: [second, first] });
});

test('discarding the expected attempt keeps the completed ones, and writes nothing when none is expected', () => {
  const done = attempt();
  completeAttempt(paths.update, done, platform);
  expectAttempt(paths.update, { attempt: attempt(), version: '1.2.0' }, platform);
  discardExpected(paths.update, platform);
  expect(readUpdateRecord(paths.update)).toEqual({ completed: [done] });
  // Every write renames a new file into place, so an unchanged inode means nothing was written.
  const before = statSync(paths.update).ino;
  discardExpected(paths.update, platform);
  expect(statSync(paths.update).ino).toBe(before);
});

test('completing a listed attempt moves it first', () => {
  const [first, second] = [attempt(), attempt()];
  completeAttempt(paths.update, first, platform);
  completeAttempt(paths.update, second, platform);
  completeAttempt(paths.update, first, platform);
  expect(readUpdateRecord(paths.update).completed).toEqual([first, second]);
});

test('an attempt leaves the list only when later ones push it past the bound', () => {
  const attempts = Array.from({ length: completedAttemptsKept + 1 }, attempt);
  for (const each of attempts) {
    completeAttempt(paths.update, each, platform);
  }
  const { completed } = readUpdateRecord(paths.update);
  expect(completed).toHaveLength(completedAttemptsKept);
  expect(completed[0]).toBe(attempts.at(-1));
  expect(completed).not.toContain(attempts[0]);
});

test('a reader keeps the first of a longer list', () => {
  const attempts = Array.from({ length: completedAttemptsKept + 3 }, attempt);
  writeFileSync(paths.update, JSON.stringify({ completed: attempts }));
  expect(readUpdateRecord(paths.update).completed).toEqual(
    attempts.slice(0, completedAttemptsKept),
  );
});

test.each([
  ['not JSON', '{"expected":'],
  ['an array', '[]'],
  ['null', 'null'],
  ['empty', ''],
])('a record that is %s reads as absent, and the next write writes it afresh', (_name, text) => {
  writeFileSync(paths.update, text);
  expect(readUpdateRecord(paths.update)).toEqual({ completed: [] });
  const done = attempt();
  completeAttempt(paths.update, done, platform);
  expect(readUpdateRecord(paths.update)).toEqual({ completed: [done] });
});

test('a record that is a FIFO reads as absent at once, and the next write replaces it', () => {
  expect(Bun.spawnSync(['mkfifo', paths.update]).exitCode).toBe(0);
  // Should the read block on the FIFO, this opens and closes its other end after 3 seconds, so the
  // test fails on the time it took rather than hanging.
  const unblocker = Bun.spawn(['sh', '-c', 'sleep 3; exec 3<>"$0"', paths.update]);
  try {
    const started = performance.now();
    expect(readUpdateRecord(paths.update)).toEqual({ completed: [] });
    expect(performance.now() - started).toBeLessThan(1000);
  } finally {
    unblocker.kill();
  }
  const done = attempt();
  completeAttempt(paths.update, done, platform);
  expect(lstatSync(paths.update).isFile()).toBe(true);
  expect(readUpdateRecord(paths.update)).toEqual({ completed: [done] });
});

test.each([
  ['an upper-case attempt', { attempt: crypto.randomUUID().toUpperCase(), version: '1.2.0' }],
  ['a version that is not semantic', { attempt: crypto.randomUUID(), version: 'next' }],
  ['a string', 'later'],
])('an expected attempt with %s reads as absent, keeping completed', (_name, expected) => {
  const done = crypto.randomUUID();
  writeFileSync(paths.update, JSON.stringify({ completed: [done], expected }));
  expect(readUpdateRecord(paths.update)).toEqual({ completed: [done] });
});

test.each([
  ['not a list', { a: 1 }],
  ['a list with an entry that is not an attempt', [crypto.randomUUID(), 'not-an-attempt']],
])('a completed list that is %s reads as empty, keeping expected', (_name, completed) => {
  const expected = { attempt: crypto.randomUUID(), version: '1.2.0' };
  writeFileSync(paths.update, JSON.stringify({ completed, expected }));
  expect(readUpdateRecord(paths.update)).toEqual({ completed: [], expected });
});

test('a write writes the two keys alone', () => {
  writeFileSync(paths.update, JSON.stringify({ completed: [], later: true }));
  const next = attempt();
  expectAttempt(paths.update, { attempt: next, version: '1.2.0' }, platform);
  expect(JSON.parse(readFileSync(paths.update, 'utf8'))).toEqual({
    completed: [],
    expected: { attempt: next, version: '1.2.0' },
  });
});

// Root reads a folder at mode 000 anyway, so this test skips there.
test.skipIf(process.getuid?.() === 0)('a state folder the Agent cannot read throws', () => {
  writeFileSync(paths.update, '{}');
  chmodSync(paths.folder, 0o000);
  expect(() => readUpdateRecord(paths.update)).toThrow();
});

const atVersion = { cli: '1.2.0', installedAgent: '1.2.0', running: '1.2.0' };

test('at start, an expected attempt at whose version both programs are is completed now', () => {
  const next = attempt();
  expectAttempt(paths.update, { attempt: next, version: '1.2.0' }, platform);
  expect(settleAtStart(paths, atVersion, platform)).toEqual({
    completed: [next],
    completedNow: true,
  });
  expect(readUpdateRecord(paths.update)).toEqual({ completed: [next] });
});

test.each([
  ['the running Agent', { ...atVersion, running: '1.1.0' }],
  ['the installed Agent', { ...atVersion, installedAgent: '1.1.0' }],
  ['an installed Agent that states no version', { ...atVersion, installedAgent: undefined }],
  ['the CLI', { ...atVersion, cli: '1.1.0' }],
  ['a CLI that states no version', { ...atVersion, cli: undefined }],
])(
  'at start, an expected attempt is discarded when %s is not at its version',
  (_name, versions) => {
    const done = attempt();
    completeAttempt(paths.update, done, platform);
    expectAttempt(paths.update, { attempt: attempt(), version: '1.2.0' }, platform);
    expect(settleAtStart(paths, versions, platform)).toEqual({
      completed: [done],
      completedNow: false,
    });
    expect(readUpdateRecord(paths.update)).toEqual({ completed: [done] });
  },
);

test('at start, with no attempt expected, the completed ones stand and nothing is written', () => {
  expect(settleAtStart(paths, atVersion, platform)).toEqual({ completed: [], completedNow: false });
  expect(existsSync(paths.update)).toBe(false);
});

test('at start, whatever was incoming or staged is removed', () => {
  mkdirSync(join(paths.incoming, 'call'), { recursive: true });
  writeFileSync(join(paths.incoming, 'call', 'agent'), 'binary');
  mkdirSync(join(paths.staged, 'attempt'), { recursive: true });
  writeFileSync(join(paths.staged, 'attempt', 'cli'), 'binary');
  settleAtStart(paths, atVersion, platform);
  expect(readdirSync(paths.incoming)).toEqual([]);
  expect(readdirSync(paths.staged)).toEqual([]);
});

// A child that answers `exit`, or never ends until it is killed when `exit` is undefined.
function fakeSpawn(exit: ChildExit | undefined): {
  spawn: Host['spawn'];
  calls: string[][];
  kills: string[];
} {
  const calls: string[][] = [];
  const kills: string[] = [];
  const spawn: Host['spawn'] = (command, args) => {
    calls.push([command, ...args]);
    const { promise: exited, resolve: settle } = Promise.withResolvers<ChildExit>();
    if (exit !== undefined) {
      settle(exit);
    }
    const empty = { bytes: new Uint8Array(), text: '' };
    const child: Child = {
      abandon: () => settle({ kind: 'abandoned', stderr: empty, stdout: empty }),
      exited,
      kill: (signal = 'SIGTERM') => {
        kills.push(signal);
      },
    };
    return child;
  };
  return { calls, kills, spawn };
}

const exited = (code: number, text: string): ChildExit => ({
  code,
  kind: 'exited',
  stderr: { bytes: new Uint8Array(), text: '' },
  stdout: { bytes: new TextEncoder().encode(text), text },
});

test.each([
  ['handspike-agent v1.2.0\n', '1.2.0'],
  ['handspike 1.2.0-next.1\n', '1.2.0-next.1'],
  ['1.2.0', '1.2.0'],
])('a binary that states %j is at %s', async (stdout, version) => {
  const { calls, spawn } = fakeSpawn(exited(0, stdout));
  expect(await queryVersion({ spawn }, ['/opt/handspike-agent'])).toBe(version);
  expect(calls).toEqual([['/opt/handspike-agent', '--version']]);
});

test('the binary is run with the words that start it', async () => {
  const { calls, spawn } = fakeSpawn(exited(0, 'handspike-agent v1.2.0'));
  await queryVersion({ spawn }, ['/opt/bun', '/opt/agent/main.ts']);
  expect(calls).toEqual([['/opt/bun', '/opt/agent/main.ts', '--version']]);
});

test.each([
  ['fails', exited(1, 'handspike-agent v1.2.0')],
  ['states no version', exited(0, 'usage: handspike-agent')],
  ['cannot start', { error: new Error('ENOENT'), kind: 'unstarted' } as const],
])('a binary that %s states no version', async (_name, exit) => {
  const { spawn } = fakeSpawn(exit);
  expect(await queryVersion({ spawn }, ['/opt/handspike-agent'])).toBeUndefined();
});

test('a binary that does not answer in time is killed and states no version', async () => {
  const { kills, spawn } = fakeSpawn(undefined);
  expect(await queryVersion({ spawn }, ['/opt/handspike-agent'], 20)).toBeUndefined();
  expect(kills).toEqual(['SIGKILL']);
});
