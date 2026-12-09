import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { placeFile, placedModeDefault } from './place.js';

test('places a file where none was, with the default mode, leaving nothing beside it', async () => {
  const folder = makeScratchDirectory('place');
  writeFileSync(join(folder, 'source'), 'new');
  const target = join(folder, 'handspike');
  await placeFile(join(folder, 'source'), target, process.platform);
  expect(readFileSync(target, 'utf8')).toBe('new');
  expect(statSync(target).mode & 0o7777).toBe(placedModeDefault);
  expect(readdirSync(folder).toSorted()).toEqual(['handspike', 'source']);
});

test('replaces a file, keeping its mode, and removes temporary files a crash left beside it', async () => {
  const folder = makeScratchDirectory('place');
  writeFileSync(join(folder, 'source'), 'new');
  const target = join(folder, 'handspike');
  writeFileSync(target, 'old', { mode: 0o700 });
  writeFileSync(join(folder, 'handspike.tmp-0123456789abcdef'), 'half');
  writeFileSync(join(folder, 'handspike-agent.tmp-0123456789abcdef'), 'another file’s');
  await placeFile(join(folder, 'source'), target, process.platform);
  expect(readFileSync(target, 'utf8')).toBe('new');
  expect(statSync(target).mode & 0o7777).toBe(0o700);
  expect(readdirSync(folder).toSorted()).toEqual([
    'handspike',
    'handspike-agent.tmp-0123456789abcdef',
    'source',
  ]);
});

test('a source that cannot be read leaves the file in place as it was, and nothing beside it', async () => {
  const folder = makeScratchDirectory('place');
  const target = join(folder, 'handspike');
  writeFileSync(target, 'old');
  await expect(placeFile(join(folder, 'missing'), target, process.platform)).rejects.toThrow();
  expect(readFileSync(target, 'utf8')).toBe('old');
  expect(readdirSync(folder)).toEqual(['handspike']);
});
