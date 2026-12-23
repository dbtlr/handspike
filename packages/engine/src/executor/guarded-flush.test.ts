import { existsSync, fstatSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, test, vi } from 'vite-plus/test';

import { sha256 } from '../capture/files.js';
import { guardedChange } from './guarded.js';

// A power loss cannot be made here, so these tests state what must be on the media before each
// step that depends on it.

const flushes = vi.hoisted(() => ({ seen: [] as string[], watch: (): string => '' }));
vi.mock('./flush.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  syncDescriptor: (fd: number) => {
    flushes.seen.push(`file of ${fstatSync(fd).size} bytes, ${flushes.watch()}`);
  },
  syncFolder: (path: string) => {
    const name = path.split('/').at(-1)!;
    flushes.seen.push(
      `folder ${name.startsWith('.handspike-') ? 'staging' : name}, ${flushes.watch()}`,
    );
  },
}));

let path = '';
let backup = '';
beforeEach(() => {
  const home = makeScratchDirectory('flush');
  path = join(home, 'file');
  backup = join(home, 'backups/file');
  writeFileSync(path, 'original', { mode: 0o600 });
  flushes.seen = [];
  flushes.watch = () => {
    const staging = readdirSync(home).find((name) => name.startsWith('.handspike-'));
    const at = existsSync(path) ? `path ${statSync(path).size}` : 'path empty';
    const named = (name: string) => join(home, staging ?? 'none', name);
    const aside =
      existsSync(named('record')) && statSync(named('record')).size > 0
        ? `, record and ${statSync(named('new')).size} aside`
        : '';
    return `${at}${aside}${existsSync(backup) ? ', backup' : ''}`;
  };
});

const expected = { sha256: sha256('original'), mode: 0o600 };
const home = () => dirname(path).split('/').at(-1);

test('the backup and the new file are flushed before they get their names, and each folder after', async () => {
  await guardedChange(path, expected, { content: 'next', mode: 0o600 }, backup);
  expect(flushes.seen).toEqual([
    `folder ${home()}, path 8`,
    'file of 8 bytes, path 8',
    'folder backups, path 8, backup',
    'file of 4 bytes, path 8, backup',
    // The record, then the names of both in the staging folder, before the exchange.
    expect.stringMatching(/^file of \d{3} bytes, path 8, record and 4 aside, backup$/u),
    'folder staging, path 8, record and 4 aside, backup',
    // The exchanged names, before the original goes.
    `folder ${home()}, path 4, record and 8 aside, backup`,
    'folder staging, path 4, record and 8 aside, backup',
  ]);
});

test('a removal is flushed once the original is gone', async () => {
  await guardedChange(path, expected, null);
  expect(flushes.seen).toEqual([`folder ${home()}, path empty`]);
});
