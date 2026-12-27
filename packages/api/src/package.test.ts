import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test } from 'vite-plus/test';

import manifest from '../package.json' with { type: 'json' };

test('the packed SDK holds every local module that its own files import', () => {
  const root = join(import.meta.dirname, '..');
  const imported = manifest.files.flatMap((file) =>
    [...readFileSync(join(root, file), 'utf8').matchAll(/from '\.\/(?<name>[^']+)\.js'/gu)].map(
      (match) => `src/${match.groups!.name}.ts`,
    ),
  );
  expect(manifest.files).toEqual(expect.arrayContaining([...new Set(imported)]));
});
