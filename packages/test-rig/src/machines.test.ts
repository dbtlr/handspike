import { expect, test } from 'vite-plus/test';

import { machineName, ownsMachine, selectKinds } from './machines.ts';

test('selectKinds keeps the rig order, drops repeats, and means Debian and macOS when empty', () => {
  expect(selectKinds(['ubuntu', 'macos', 'linux', 'macos'])).toEqual(['linux', 'macos', 'ubuntu']);
  expect(selectKinds([])).toEqual(['linux', 'macos']);
  expect(selectKinds(undefined)).toEqual(['linux', 'macos']);
});

test('a test machine is named for its kind and for the state directory that owns it', () => {
  // The suffix is the start of the SHA-256 of the path, computed with shasum.
  expect(machineName('linux', '/repo/.scratch/test-rig')).toBe('handspike-rig-linux-8cf5b37c');
  expect(machineName('macos', '/other/.scratch/test-rig')).toBe('handspike-rig-macos-94cfdc5c');
});

test('a state directory owns only the exact names of its own test machines', () => {
  const stateDir = '/repo/.scratch/test-rig';
  expect(ownsMachine(stateDir, 'handspike-rig-linux-8cf5b37c')).toBe(true);
  expect(ownsMachine(stateDir, 'handspike-rig-macos-8cf5b37c')).toBe(true);
  expect(ownsMachine(stateDir, 'handspike-rig-ubuntu-8cf5b37c')).toBe(true);
  expect(ownsMachine(stateDir, 'handspike-rig-linux-94cfdc5c')).toBe(false);
  expect(ownsMachine(stateDir, 'handspike-rig-linux')).toBe(false);
  expect(ownsMachine(stateDir, 'handspike-rig-linux-8cf5b37c-copy')).toBe(false);
});
