import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { healthAnswerSchema } from '@handspike/api/health.js';
import { apiPrefix, healthPath } from '@handspike/api/paths.js';
import { makeScratchDirectory } from '@handspike/service/scratch-directory.js';
import { mockProcess } from '@loomcli/testing';
import type { MockFields } from '@loomcli/testing';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { agent } from '../application.js';
import { agentStatePaths } from '../state/folder.js';
import { openLocalLog } from '../state/log.js';
import { readUpdateRecord } from '../state/update-record.js';

const uid = process.getuid?.() ?? 0;
let scratch = '';
let state = '';

beforeEach(() => {
  scratch = makeScratchDirectory();
  state = join(scratch, 'state');
});

afterEach(() => {
  rmSync(scratch, { recursive: true });
});

const serveProcess = (fields: Partial<MockFields> = {}) =>
  mockProcess({
    argv: ['serve', '--listen', '127.0.0.1:0', '--state', state],
    env: { HOME: join(scratch, 'home') },
    platform: process.platform,
    uid,
    ...fields,
  });

const listening = /Listening on 127\.0\.0\.1:(\d+)/u;

// Starts serve, waits until it listens, and gives the run, its mock, and its port.
async function startServe(fields: Partial<MockFields> = {}) {
  const mock = serveProcess(fields);
  const running = agent.run({ process: mock });
  await expect.poll(() => mock.stderr.text).toMatch(listening);
  const port = Number(listening.exec(mock.stderr.text)?.[1]);
  return { mock, port, running };
}

const logIdentityOf = (text: string): string | undefined =>
  /log (?<identity>[0-9a-f-]{36})/u.exec(text)?.groups?.identity;

test('serve answers health as the Agent and refuses another path without the version header', async () => {
  const { mock, port, running } = await startServe();
  const health = await fetch(`http://127.0.0.1:${port}${healthPath}`);
  expect(health.status).toBe(200);
  expect(healthAnswerSchema.parse(await health.json())).toMatchObject({
    program: 'agent',
    status: 'ok',
  });
  expect((await fetch(`http://127.0.0.1:${port}${apiPrefix}/other`)).status).toBe(426);
  mock.signals.raise('SIGTERM');
  expect(await running).toBe(143);
});

test('serve says the address, the state folder, the instance, and the log identity on one line', async () => {
  const { mock, running } = await startServe();
  const line = mock.stderr.text.split('\n').find((each) => listening.test(each)) ?? '';
  expect(line).toContain(`state folder ${state}`);
  expect(line).toMatch(/instance [0-9a-f-]{36}/u);
  expect(logIdentityOf(line)).toBeDefined();
  mock.signals.raise('SIGTERM');
  await running;
});

test('a second serve on the same state folder fails at once with the lock error', async () => {
  const first = await startServe();
  const second = serveProcess();
  expect(await agent.run({ process: second })).toBe(75);
  expect(second.stderr.text).toContain('Another Agent is already running');
  first.mock.signals.raise('SIGTERM');
  expect(await first.running).toBe(143);
  // The lock is released when serve stops.
  const third = await startServe();
  third.mock.signals.raise('SIGTERM');
  expect(await third.running).toBe(143);
});

test('entries appended in one run are read back after a restart, under the same log identity', async () => {
  const first = await startServe();
  const identity = logIdentityOf(first.mock.stderr.text);
  first.mock.signals.raise('SIGTERM');
  await first.running;

  const paths = agentStatePaths(state);
  const log = openLocalLog({ now: new Date().toISOString(), paths, platform: process.platform });
  log.append({ kind: 'observed', occurredAt: '2026-11-30T00:00:00.000Z', payload: { a: 1 } });
  log.close();

  const second = await startServe();
  expect(logIdentityOf(second.mock.stderr.text)).toBe(identity);
  second.mock.signals.raise('SIGTERM');
  await second.running;

  const again = openLocalLog({ now: new Date().toISOString(), paths, platform: process.platform });
  try {
    expect(again.identity.identity).toBe(identity);
    expect(again.readSince(0, 10).map((entry) => entry.payload)).toEqual([{ a: 1 }]);
  } finally {
    again.close();
  }
});

test('serve refuses to run as root and touches nothing', async () => {
  const mock = serveProcess({ uid: 0 });
  expect(await agent.run({ process: mock })).toBe(77);
  expect(mock.stderr.text).toContain('The Agent never runs as root.');
  expect(existsSync(state)).toBe(false);
});

test('a bad listen address fails before the state folder is touched', async () => {
  const mock = serveProcess({ argv: ['serve', '--listen', 'nowhere', '--state', state] });
  expect(await agent.run({ process: mock })).toBe(64);
  expect(existsSync(state)).toBe(false);
});

test('serve resolves a relative state folder against the working folder', async () => {
  const { mock, running } = await startServe({
    argv: ['serve', '--listen', '127.0.0.1:0', '--state', 'relative'],
    cwd: scratch,
  });
  expect(mock.stderr.text).toContain(`state folder ${join(scratch, 'relative')}`);
  mock.signals.raise('SIGTERM');
  await running;
});

test('serve with no state folder given keeps its state under HOME', async () => {
  const home = join(scratch, 'home');
  const { mock, running } = await startServe({ argv: ['serve', '--listen', '127.0.0.1:0'] });
  expect(
    existsSync(join(home, '.local', 'state', 'handspike-agent', 'state', 'log', 'agent.db')),
  ).toBe(true);
  mock.signals.raise('SIGTERM');
  await running;
});

test('an unreadable credential store stops the start before the log is opened', async () => {
  mkdirSync(state, { mode: 0o700 });
  writeFileSync(join(state, 'credentials.json'), 'not json');
  const mock = serveProcess();
  expect(await agent.run({ process: mock })).toBe(78);
  expect(mock.stderr.text).toContain('credentials.json');
  expect(existsSync(join(state, 'log'))).toBe(false);
});

test('serve settles the update record and clears staged binaries at start', async () => {
  const paths = agentStatePaths(state);
  mkdirSync(join(paths.staged, 'attempt'), { mode: 0o700, recursive: true });
  writeFileSync(join(paths.staged, 'attempt', 'agent'), 'binary');
  writeFileSync(
    paths.update,
    JSON.stringify({
      completed: [],
      expected: { attempt: crypto.randomUUID(), version: '99.0.0' },
    }),
  );
  const asked: string[][] = [];
  const { mock, running } = await startServe({
    program: ['/opt/handspike-agent'],
    programs: {
      '/opt/handspike-agent': ({ args }) => {
        asked.push([...args]);
        return { stdout: 'handspike-agent v0.0.0\n' };
      },
    },
  });
  expect(asked).toEqual([['--version']]);
  expect(readdirSync(paths.staged)).toEqual([]);
  expect(readUpdateRecord(paths.update)).toEqual({ completed: [] });
  mock.signals.raise('SIGTERM');
  await running;
});

test('serve says where an old log it moved aside went', async () => {
  const paths = agentStatePaths(state);
  mkdirSync(paths.logFolder, { mode: 0o700, recursive: true });
  writeFileSync(paths.log, 'not a database '.repeat(100));
  const { mock, running } = await startServe();
  expect(mock.stderr.text).toContain(paths.movedAside);
  mock.signals.raise('SIGTERM');
  await running;
});
