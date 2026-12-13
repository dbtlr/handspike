import { expect, test } from 'vite-plus/test';

import { inventorySchema, needsFactsSchema } from './schema.js';

test('a recipe selects checks by name, never by shell text or a relative path', () => {
  const names = ['git', 'xcode-tools', 'homebrew', 'program:clang++', 'writable:~/Build Tools'];
  expect(needsFactsSchema.parse(names)).toEqual(names);
  for (const name of [
    'run:date',
    'program:foo/bar',
    'program:foo; date',
    'writable:relative',
    'writable:~/../etc',
    'writable:/bin\0bad',
  ]) {
    expect(needsFactsSchema.safeParse([name]).success, name).toBe(false);
  }
});

test('an incomplete check must say why and cannot carry a positive answer', () => {
  const inventory = {
    collectedAt: '2026-12-13T00:00:00.000Z',
    platform: 'Linux',
    release: '13',
    architecture: 'arm64',
    cpu: 'arm64',
    cores: 2,
    memoryBytes: 2048,
    account: 'user',
    groups: ['staff'],
    disks: [],
    locations: [],
    issues: [],
    software: [{ path: '/bin/tool\nname', kind: 'executable' }],
  };
  const accepted = (git: unknown) =>
    inventorySchema.safeParse({ ...inventory, facts: { git } }).success;
  expect(accepted({ status: 'unknown', reason: 'unreadable' })).toBe(true);
  expect(accepted({ status: 'unknown' })).toBe(false);
  expect(accepted({ status: 'yes', reason: 'unreadable' })).toBe(false);
  expect(accepted({ status: 'no' })).toBe(true);
});
