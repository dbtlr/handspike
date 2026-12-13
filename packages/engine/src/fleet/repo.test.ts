import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { InvalidFleetFileError, loadFleet } from './repo.js';

function repo(files: Record<string, string>): string {
  const dir = makeScratchDirectory('repo');
  mkdirSync(join(dir, 'fleet', 'hosts'), { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

test('loadFleet applies host defaults', async () => {
  const dir = repo({
    'fleet/hosts/box.yaml': 'name: box\nos: debian\ntags: [server]\nssh: me@box\n',
  });
  const fleet = await loadFleet(dir);
  expect(fleet.hosts).toEqual([
    {
      name: 'box',
      os: 'debian',
      access: 'admin',
      lifecycle: 'long-lived',
      ssh: 'me@box',
      tags: ['server'],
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

test.each([
  ['fleet/hosts/box.yaml', 'name: box\nos: debian\nroles: []'],
  ['fleet/roles/server.yaml', 'name: server'],
  ['layers/role-server/files/item', 'text'],
])('refuses old configuration at %s and explains the migration', async (path, value) => {
  await expect(loadFleet(repo({ [path]: value }))).rejects.toThrow(
    /roles.*tags.*role-.*tag-.*Node/,
  );
});

test('loadFleet rejects a mismatched name and an unknown key', async () => {
  await expect(
    loadFleet(repo({ 'fleet/hosts/box.yaml': 'name: other\nos: debian\n' })),
  ).rejects.toThrow(/file is named "box"/);
  await expect(
    loadFleet(repo({ 'fleet/hosts/box.yaml': 'name: box\nos: debian\nsudo: true\n' })),
  ).rejects.toThrow(InvalidFleetFileError);
});

test('a linked role registry cannot silently drop its declarations', async () => {
  const dir = repo({ 'old/server.yaml': 'name: server' });
  symlinkSync(join(dir, 'old'), join(dir, 'fleet/roles'));
  await expect(loadFleet(dir)).rejects.toThrow(/fleet\/roles.*tags/);
});
