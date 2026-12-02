import { statSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { takeExclusiveLock } from './exclusive-lock.js';

test('a second take is refused while the first holds the lock, and succeeds after release', () => {
  const file = join(makeScratchDirectory('exclusive-lock-'), 'a.lock');
  const lock = takeExclusiveLock(file);
  expect(lock).toBeDefined();
  expect(takeExclusiveLock(file)).toBeUndefined();
  lock?.release();
  const again = takeExclusiveLock(file);
  expect(again).toBeDefined();
  again?.release();
});

test('the lock file is readable only by its owner', () => {
  const file = join(makeScratchDirectory('exclusive-lock-'), 'a.lock');
  takeExclusiveLock(file)?.release();
  expect(statSync(file).mode & 0o777).toBe(0o600);
});

test('another process is refused while this one holds the lock, even after a refused second take here', async () => {
  const file = join(makeScratchDirectory('exclusive-lock-'), 'a.lock');
  const lock = takeExclusiveLock(file);
  // A take in the same process is refused, and must not loosen the lock the first one holds.
  expect(takeExclusiveLock(file)).toBeUndefined();
  const child = Bun.spawn(
    [
      process.execPath,
      '-e',
      `import { takeExclusiveLock } from ${JSON.stringify(join(import.meta.dirname, 'exclusive-lock.ts'))};` +
        `console.log(takeExclusiveLock(${JSON.stringify(file)}) === undefined ? 'refused' : 'taken');`,
    ],
    { stderr: 'pipe', stdout: 'pipe' },
  );
  expect((await new Response(child.stdout).text()).trim()).toBe('refused');
  lock?.release();
});
