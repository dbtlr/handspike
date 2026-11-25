import { expect, test } from 'bun:test';
/// <reference types="bun" />
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { mockProcess } from '@loomcli/testing';

import { handspike } from '../application.js';

function sandbox(): { repo: string; home: string } {
  const repo = mkdtempSync(join(tmpdir(), 'handspike-repo-'));
  const home = mkdtempSync(join(tmpdir(), 'handspike-home-'));
  mkdirSync(join(repo, 'fleet', 'hosts'), { recursive: true });
  mkdirSync(join(repo, 'fleet', 'roles'), { recursive: true });
  writeFileSync(join(repo, 'fleet', 'roles', 'workstation.yaml'), 'name: workstation\n');
  return { repo, home };
}

async function run(argv: string[], { repo, home }: { repo: string; home: string }) {
  const mock = mockProcess({ argv, cwd: repo, env: { HOME: home } });
  const code = await handspike.run({ process: mock });
  return { code, stdout: mock.stdout.text, stderr: mock.stderr.text };
}

test('host add --this writes the host file and the identity, and list marks it', async () => {
  const box = sandbox();
  const added = await run(
    [
      'host',
      'add',
      'laptop',
      '--os',
      'darwin',
      '--role',
      'workstation',
      '--harness',
      'claude',
      '--this',
    ],
    box,
  );
  expect(added.code).toBe(0);
  expect(readFileSync(join(box.repo, 'fleet', 'hosts', 'laptop.yaml'), 'utf8')).toContain(
    'os: darwin',
  );
  expect(readFileSync(join(box.home, '.config', 'handspike', 'host'), 'utf8')).toBe('laptop\n');

  const listed = await run(['host', 'list', '--format', 'json'], box);
  expect(JSON.parse(listed.stdout)).toEqual([
    expect.objectContaining({
      name: 'laptop',
      roles: ['workstation'],
      harnesses: ['claude'],
      self: true,
    }),
  ]);
});

test('host add rejects an unknown role and writes nothing', async () => {
  const box = sandbox();
  const added = await run(['host', 'add', 'box', '--os', 'debian', '--role', 'gpu'], box);
  expect(added.code).toBe(1);
  expect(added.stderr).toContain('Unknown roles: gpu');
  expect(existsSync(join(box.repo, 'fleet', 'hosts', 'box.yaml'))).toBe(false);
});

test('host show with no identity says how to set one', async () => {
  const shown = await run(['host', 'show'], sandbox());
  expect(shown.code).toBe(1);
  expect(shown.stderr).toContain('handspike host add <name> --this');
});
