import { chmodSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { bundleDigest } from '@handspike/service/bundle-digest.js';
import { takeExclusiveLock } from '@handspike/service/exclusive-lock.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { expect, test } from 'vite-plus/test';

import { agent } from './application.js';
import { ListBusyError, approve, readApprovals, refusal, withdraw } from './approvals.js';
import { makeList, privilegedNode } from './privileged.fixture.js';

const [one, two] = ['one', 'two'].map(bundleDigest) as [string, string];
const step = (action: string) => ({ action, before: null, key: action, reason: 'selected' });

async function run(...argv: string[]) {
  const mock = mockProcess({ argv });
  return { code: await agent.run({ process: mock }), text: mock.stderr.text };
}

test('an approval holds one bundle and its actions, and a new one under its name replaces both', () => {
  const paths = privilegedNode(makeScratchDirectory('approvals'));
  expect(refusal(paths, 'one', [step('add')])).toContain(one);
  approve(paths, 'apt', { actions: ['add', 'add'], bundle: one, tasks: [] });
  expect(readApprovals(paths)).toMatchObject({ apt: { actions: ['add'], bundle: one, tasks: [] } });
  expect(refusal(paths, 'one', [step('add')])).toBeUndefined();
  expect(refusal(paths, 'one', [step('add'), step('drop')])).toMatch(/not for: drop/u);
  approve(paths, 'apt', { actions: ['drop'], bundle: two, tasks: [] });
  expect(refusal(paths, 'one', [step('add')])).toContain('has not approved');
  expect(refusal(paths, 'two', [step('add')])).toMatch(/not for: add/u);
});

test('a task needs its own name in the approval, beside the code and the action', () => {
  const paths = privilegedNode(makeScratchDirectory('approvals'));
  approve(paths, 'apt', { actions: ['add'], bundle: one, tasks: [] });
  expect(refusal(paths, 'one', [step('add')])).toBeUndefined();
  expect(refusal(paths, 'one', [step('add')], 'update')).toMatch(/not for the task update/u);
  expect(refusal(paths, 'one', [step('add')], 'update')).toContain(one);
  approve(paths, 'apt', { actions: ['add'], bundle: one, tasks: ['update', 'update'] });
  expect(readApprovals(paths)).toMatchObject({ apt: { tasks: ['update'] } });
  expect(refusal(paths, 'one', [step('add')], 'update')).toBeUndefined();
  expect(refusal(paths, 'one', [step('drop')], 'update')).toMatch(/not for: drop/u);
  expect(refusal(paths, 'one', [step('add')], 'other')).toMatch(/not for the task other/u);
});

test('a list from before tasks could be named approves no task', () => {
  const paths = privilegedNode(makeScratchDirectory('approvals'));
  const old = { actions: ['add'], approvedAt: '2026-12-01T00:00:00Z', bundle: one };
  makeList(paths, JSON.stringify({ apt: old }));
  expect(refusal(paths, 'one', [step('add')])).toBeUndefined();
  expect(refusal(paths, 'one', [step('add')], 'update')).toMatch(/not for the task/u);
});

test('a bundle has one name, so withdrawing that name ends its approval', () => {
  const paths = privilegedNode(makeScratchDirectory('approvals'));
  approve(paths, 'trial', { actions: ['add', 'drop'], bundle: one, tasks: [] });
  expect(approve(paths, 'apt', { actions: ['add'], bundle: one, tasks: [] })).toBe('trial');
  expect(Object.keys(readApprovals(paths))).toEqual(['trial']);
  expect(withdraw(paths, 'apt')).toBe(false);
  expect(withdraw(paths, 'constructor')).toBe(false);
  expect(withdraw(paths, 'trial')).toBe(true);
  expect(refusal(paths, 'one', [step('add')])).toContain('has not approved');
});

test('everyone can read the list, and only its owner can change it', () => {
  const paths = privilegedNode(makeScratchDirectory('approvals'));
  // A strict umask in the operator's shell must not hide the list from the Agent.
  const umask = process.umask(0o077);
  try {
    approve(paths, 'apt', { actions: ['add'], bundle: one, tasks: [] });
  } finally {
    process.umask(umask);
  }
  expect(statSync(paths.approvals).mode & 0o777).toBe(0o644);
  expect(statSync(dirname(paths.approvals)).mode & 0o777).toBe(0o755);
  for (const path of [paths.approvals, dirname(paths.approvals)]) {
    const { mode } = statSync(path);
    chmodSync(path, 0o777);
    expect(refusal(paths, 'one', [step('add')])).toContain('others than root');
    expect(() => approve(paths, 'more', { actions: ['add'], bundle: two, tasks: [] })).toThrow();
    chmodSync(path, mode);
  }
  expect(refusal({ ...paths, owner: paths.owner + 1 }, 'one', [step('add')])).toContain('others');
});

test('two commands never change the list at the same time', () => {
  const paths = privilegedNode(makeScratchDirectory('approvals'));
  approve(paths, 'apt', { actions: ['add'], bundle: one, tasks: [] });
  const lock = takeExclusiveLock(join(dirname(paths.approvals), 'lock'))!;
  expect(() => withdraw(paths, 'apt')).toThrow(ListBusyError);
  expect(() => approve(paths, 'more', { actions: ['add'], bundle: two, tasks: [] })).toThrow(
    ListBusyError,
  );
  // The Agent and the helper only read, so they never wait.
  expect(refusal(paths, 'one', [step('add')])).toBeUndefined();
  lock.release();
  expect(withdraw(paths, 'apt')).toBe(true);
});

test('a damaged list approves nothing and is not replaced', () => {
  const paths = privilegedNode(makeScratchDirectory('approvals'));
  makeList(paths, '{"apt":');
  expect(refusal(paths, 'one', [step('add')])).toContain('unreadable');
  expect(() => approve(paths, 'apt', { actions: ['add'], bundle: one, tasks: [] })).toThrow();
  expect(readFileSync(paths.approvals, 'utf8')).toBe('{"apt":');
});

test('the commands reject a short digest, no action, and a root helper started by hand', async () => {
  expect((await run('approve', 'apt', '--bundle', 'abc', '--action', 'add')).code).not.toBe(0);
  expect((await run('approve', 'apt', '--bundle', one)).text).toContain('--action');
  const mock = mockProcess({ argv: ['privileged', '--inventory-as', 'user'], stdin: '{}' });
  expect(await agent.run({ process: mock })).toBe(1);
  expect(mock.stderr.text).toContain('runs as root');
});
