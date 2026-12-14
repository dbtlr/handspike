import { Database } from 'bun:sqlite';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test } from 'vite-plus/test';

import { backUpDatabase, scanFolder, textsHolding } from './leaks.js';
import { makeScratchDirectory } from './scratch.js';

const value = 'copper lantern drifts north';

test('a scan names each file at any depth that holds the value, raw, as JSON, or URL-encoded', () => {
  const folder = makeScratchDirectory('leaks');
  mkdirSync(join(folder, 'a/b'), { recursive: true });
  writeFileSync(join(folder, 'raw.txt'), `before ${value} after`);
  writeFileSync(join(folder, 'a/b/encoded.txt'), `q=${encodeURIComponent(value)}`);
  writeFileSync(join(folder, 'a/plus.txt'), `q=${value.replaceAll(' ', '+')}`);
  writeFileSync(join(folder, 'a/clean.txt'), 'copper lantern drifts south');
  expect(scanFolder(folder, value)).toEqual({
    holding: ['a/b/encoded.txt', 'a/plus.txt', 'raw.txt'],
    scanned: ['a/b/encoded.txt', 'a/clean.txt', 'a/plus.txt', 'raw.txt'],
  });
});

test('a scan skips a pipe rather than waiting on it, and a missing folder scans nothing', () => {
  const folder = makeScratchDirectory('leaks');
  execFileSync('mkfifo', [join(folder, 'pipe')]);
  expect(scanFolder(folder, value)).toEqual({ holding: [], scanned: [] });
  expect(scanFolder(join(folder, 'missing'), value)).toEqual({ holding: [], scanned: [] });
});

test('a database backup keeps what the database holds, and texts are searched as well', () => {
  const folder = makeScratchDirectory('leaks');
  const database = new Database(join(folder, 'source.db'));
  database.run('CREATE TABLE t (v TEXT)');
  database.run('INSERT INTO t VALUES (?)', [value]);
  mkdirSync(join(folder, 'backup'));
  backUpDatabase(database, join(folder, 'backup/copy.db'));
  database.close();
  expect(scanFolder(join(folder, 'backup'), value).holding).toEqual(['copy.db']);
  expect(textsHolding(['clean', `x ${value}`], value)).toEqual([`x ${value}`]);
});
