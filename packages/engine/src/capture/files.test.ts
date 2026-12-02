import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { onDisk } from './files.js';

test('a home reached through a link gives the same home-relative text as the real home', async () => {
  // As on macOS, where a home under /var is reached through the /var -> /private/var link.
  const scratch = makeScratchDirectory('on-disk');
  const realHome = join(scratch, 'real-home');
  const linkedHome = join(scratch, 'linked-home');
  mkdirSync(join(realHome, '.agents', 'skills', 'foo'), { recursive: true });
  symlinkSync(realHome, linkedHome);

  expect(await onDisk(linkedHome, join(realHome, '.agents', 'skills', 'foo'))).toBe(
    '~/.agents/skills/foo',
  );
  expect(await onDisk(linkedHome, join(linkedHome, '.agents', 'skills', 'foo'))).toBe(
    '~/.agents/skills/foo',
  );
});
