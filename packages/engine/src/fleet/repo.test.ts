import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { InvalidFleetFileError, loadFleet, locateRepo, RepoNotFoundError } from './repo.js';

function repo(files: Record<string, string>): string {
  const dir = makeScratchDirectory('repo');
  mkdirSync(join(dir, 'fleet', 'hosts'), { recursive: true });
  mkdirSync(join(dir, 'fleet', 'roles'), { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

test('locateRepo walks up from a nested directory', () => {
  const dir = repo({});
  mkdirSync(join(dir, 'cli', 'src'), { recursive: true });
  expect(locateRepo(undefined, join(dir, 'cli', 'src'))).toBe(dir);
});

test('locateRepo fails outside a repository', () => {
  expect(() => locateRepo(undefined, makeScratchDirectory('no-repo'))).toThrow(RepoNotFoundError);
});

test('loadFleet applies host defaults', async () => {
  const dir = repo({
    'fleet/roles/server.yaml': 'name: server\n',
    'fleet/hosts/box.yaml': 'name: box\nos: debian\nroles: [server]\nssh: me@box\n',
  });
  const fleet = await loadFleet(dir);
  expect(fleet.hosts).toEqual([
    {
      name: 'box',
      os: 'debian',
      roles: ['server'],
      access: 'admin',
      lifecycle: 'long-lived',
      ssh: 'me@box',
      harnesses: [],
      tags: [],
      grants: [],
    },
  ]);
});

test('loadFleet reads the grants a host declares, and rejects a grant name the Hub does not know', async () => {
  const fleet = await loadFleet(
    repo({ 'fleet/hosts/box.yaml': 'name: box\nos: debian\ngrants: [apply]\n' }),
  );
  expect(fleet.hosts[0]?.grants).toEqual(['apply']);
  await expect(
    loadFleet(repo({ 'fleet/hosts/box.yaml': 'name: box\nos: debian\ngrants: [manage]\n' })),
  ).rejects.toThrow(InvalidFleetFileError);
});

test('loadFleet rejects an undeclared role, a mismatched name, and an unknown key', async () => {
  await expect(
    loadFleet(repo({ 'fleet/hosts/box.yaml': 'name: box\nos: debian\nroles: [gpu]\n' })),
  ).rejects.toThrow(InvalidFleetFileError);
  await expect(
    loadFleet(repo({ 'fleet/hosts/box.yaml': 'name: other\nos: debian\n' })),
  ).rejects.toThrow(/file is named "box"/);
  await expect(
    loadFleet(repo({ 'fleet/hosts/box.yaml': 'name: box\nos: debian\nsudo: true\n' })),
  ).rejects.toThrow(InvalidFleetFileError);
});
