import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/service/scratch-directory.js';
import { mockProcess } from '@loomcli/testing';
import type { MockFields } from '@loomcli/testing';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import Package from '../../package.json' with { type: 'json' };
import { agent } from '../application.js';
import { agentStatePaths, lockStateFolder, prepareStateFolder } from '../state/folder.js';
import { readUpdateRecord } from '../state/update-record.js';

const uid = process.getuid?.() ?? 0;
let scratch = '';
let home = '';
let state = '';
const attempt = crypto.randomUUID();

beforeEach(() => {
  scratch = makeScratchDirectory();
  home = join(scratch, 'home');
  state = join(scratch, 'state');
});

afterEach(() => {
  rmSync(scratch, { recursive: true });
});

const run = async (argv: string[], fields: Partial<MockFields> = {}) => {
  const mock = mockProcess({
    argv: ['expect-attempt', ...argv],
    env: { HOME: home },
    platform: 'linux',
    uid,
    ...fields,
  });
  return { code: await agent.run({ process: mock }), mock };
};

test('it records the attempt as expected, with the binary own version, and releases the lock', async () => {
  const { code } = await run([attempt, '--state', state]);
  expect(code).toBe(0);
  expect(readUpdateRecord(agentStatePaths(state).update)).toEqual({
    completed: [],
    expected: { attempt, version: Package.version },
  });
  lockStateFolder(agentStatePaths(state)).release();
});

test('it says the next start discards the attempt, since the CLI version cannot be read yet', async () => {
  const { mock } = await run([attempt, '--state', state]);
  expect(mock.stderr.text).toContain(`Recorded attempt ${attempt}`);
  expect(mock.stderr.text).toContain('discards it');
  expect(mock.stderr.text).not.toContain('completes attempt');
});

test('it refuses root and touches nothing', async () => {
  const { code, mock } = await run([attempt, '--state', state], { uid: 0 });
  expect(code).toBe(77);
  expect(mock.stderr.text).toContain('The Agent never runs as root.');
  expect(existsSync(state)).toBe(false);
});

test('it refuses an attempt identity that is not a lower-case UUID', async () => {
  const { code } = await run([attempt.toUpperCase(), '--state', state]);
  // Loom's exit code for a usage error.
  expect(code).toBe(2);
  expect(existsSync(state)).toBe(false);
});

test('it fails at once while the Agent holds the state folder', async () => {
  const lock = lockStateFolder(prepareStateFolder(state, uid, process.platform, () => {}));
  try {
    const { code, mock } = await run([attempt, '--state', state]);
    expect(code).toBe(75);
    expect(mock.stderr.text).toContain('Another Agent is already running');
  } finally {
    lock.release();
  }
  expect(readUpdateRecord(agentStatePaths(state).update)).toEqual({ completed: [] });
});

test('with no --state it uses the state folder the installed unit names', async () => {
  const unitFolder = join(home, '.config', 'systemd', 'user');
  mkdirSync(unitFolder, { recursive: true });
  writeFileSync(
    join(unitFolder, 'dev.handspike.agent.service'),
    [
      '[Service]',
      `Environment="HANDSPIKE_AGENT_STATE=${state}"`,
      'Environment="HANDSPIKE_AGENT_LISTEN=127.0.0.1:7421"',
      '',
    ].join('\n'),
  );
  expect((await run([attempt])).code).toBe(0);
  expect(readUpdateRecord(agentStatePaths(state).update).expected?.attempt).toBe(attempt);
});

test('with no --state and an installed unit it cannot read, it fails naming the unit', async () => {
  const unitFolder = join(home, '.config', 'systemd', 'user');
  mkdirSync(unitFolder, { recursive: true });
  writeFileSync(join(unitFolder, 'dev.handspike.agent.service'), '[Service]\n');
  const { code, mock } = await run([attempt]);
  expect(code).toBe(78);
  expect(mock.stderr.text).toContain('dev.handspike.agent.service');
});

test('with no --state and no installed unit it uses the default state folder', async () => {
  expect((await run([attempt])).code).toBe(0);
  const folder = join(home, '.local', 'state', 'handspike-agent', 'state');
  expect(readUpdateRecord(agentStatePaths(folder).update).expected?.attempt).toBe(attempt);
});
