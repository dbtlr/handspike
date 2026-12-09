import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { buildName, buildsFolderFrom, defaultBuildsFolder, hubBuilds } from './builds.js';

const sha256 = (text: string): string => new Bun.CryptoHasher('sha256').update(text).digest('hex');

test('the builds folder sits beside the database unless --builds names one', () => {
  expect(defaultBuildsFolder('/state/handspike-hub/hub.db')).toBe('/state/handspike-hub/builds');
  expect(buildsFolderFrom({ cwd: '/work' }, undefined, '/state/hub.db')).toBe('/state/builds');
  expect(buildsFolderFrom({ cwd: '/work' }, 'builds', '/state/hub.db')).toBe('/work/builds');
});

test('a version folder names each binary by program and target', () => {
  expect(buildName('agent', 'linux-x64-musl')).toBe('handspike-agent-linux-x64-musl');
  expect(buildName('cli', 'darwin-arm64')).toBe('handspike-darwin-arm64');
});

test('a build is hashed when first read and again once it changes; a missing one or an unknown target is none', async () => {
  const folder = makeScratchDirectory('hub-builds-');
  mkdirSync(join(folder, '0.5.2'));
  const builds = hubBuilds(folder, '0.5.2');
  expect(await builds.file('agent', 'linux-x64')).toBeUndefined();
  expect(await builds.file('agent', '../linux-x64')).toBeUndefined();

  const path = join(folder, '0.5.2', 'handspike-agent-linux-x64');
  writeFileSync(path, 'agent build');
  expect(await builds.file('agent', 'linux-x64')).toEqual({
    path,
    sha256: sha256('agent build'),
    size: 11,
  });
  writeFileSync(path, 'agent build, again');
  expect((await builds.file('agent', 'linux-x64'))?.sha256).toBe(sha256('agent build, again'));
  expect(await hubBuilds(folder, '0.5.3').file('agent', 'linux-x64')).toBeUndefined();
});
