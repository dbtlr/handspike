import type { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { fsyncSync, openSync, renameSync, rmdirSync } from 'node:fs';
import { join, relative } from 'node:path';

import { makeScratchDirectory } from '@handspike/service/scratch-directory.js';
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test';

import { writeFileDurably } from './durable.js';
import type { AgentStatePaths } from './folder.js';
import { prepareStateFolder } from './folder.js';
import { openLocalLog } from './log.js';
import type { LocalLog } from './log.js';

// The order of the flushes behind the crash-safety claims of `./durable.ts`, `./folder.ts`, and
// `./log.ts`: every rename and every new folder is followed by a flush of the folder it changed,
// and every file is flushed before it is renamed into place. The file-system calls go through a
// recording `node:fs`; on `linux` every flush is an `fsync`, so each one is recorded. A durable
// write's temporary file is opened exclusively, which a fixed random name lets a test check.

const recorded = vi.hoisted(() => ({
  events: [] as string[],
  paths: new Map<number, string>(),
  /** The bytes `randomBytes` gives, when a test fixes them. */
  random: undefined as Buffer | undefined,
}));

// The calls the recording `node:fs` wraps.
type Recorded = {
  readonly fsyncSync: typeof fsyncSync;
  readonly mkdirSync: typeof mkdirSync;
  readonly openSync: typeof openSync;
  readonly renameSync: typeof renameSync;
  readonly rmdirSync: typeof rmdirSync;
  readonly rmSync: typeof rmSync;
};

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<Recorded>();
  return {
    ...fs,
    fsyncSync: (fd: number) => {
      recorded.events.push(`fsync ${recorded.paths.get(fd) ?? String(fd)}`);
      fs.fsyncSync(fd);
    },
    mkdirSync: (...args: Parameters<typeof fs.mkdirSync>) => {
      recorded.events.push(`mkdir ${String(args[0])}`);
      return fs.mkdirSync(...args);
    },
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      const fd = fs.openSync(...args);
      recorded.paths.set(fd, String(args[0]));
      return fd;
    },
    renameSync: (from: string, to: string) => {
      recorded.events.push(`rename ${from} ${to}`);
      fs.renameSync(from, to);
    },
    rmSync: (...args: Parameters<typeof fs.rmSync>) => {
      recorded.events.push(`rm ${String(args[0])}`);
      fs.rmSync(...args);
    },
    rmdirSync: (path: string) => {
      recorded.events.push(`rmdir ${path}`);
      fs.rmdirSync(path);
    },
  };
});

vi.mock('node:crypto', async (importOriginal) => {
  const crypto = await importOriginal<{ readonly randomBytes: typeof randomBytes }>();
  return {
    ...crypto,
    randomBytes: (size: number) => recorded.random ?? crypto.randomBytes(size),
  };
});

const platform = 'linux';
const uid = process.getuid?.() ?? 0;
const now = '2026-11-30T23:55:34.434Z';
const movedName = '2026-11-30T23-55-34.434Z';
let scratch = '';
let paths: AgentStatePaths;
const opened: LocalLog[] = [];

beforeEach(() => {
  scratch = makeScratchDirectory();
  paths = prepareStateFolder(join(scratch, 'state'), uid, platform, () => {});
  recorded.events = [];
  recorded.random = undefined;
});

afterEach(() => {
  for (const log of opened.splice(0)) {
    log.close();
  }
  rmSync(scratch, { recursive: true });
});

// The events since the last call, each path relative to the state folder.
function events(): string[] {
  const taken = recorded.events.splice(0);
  return taken.map((event) =>
    event
      .split(' ')
      .map((word) => (word.startsWith(scratch) ? relative(paths.folder, word) || '.' : word))
      .join(' '),
  );
}

const open = (): LocalLog => {
  const log = openLocalLog({ now, paths, platform });
  opened.push(log);
  return log;
};

const closeAll = (): void => {
  for (const log of opened.splice(0)) {
    log.close();
  }
};

test('a durable write flushes the file, then renames it into place, then flushes the folder', () => {
  recorded.random = Buffer.from('0123456789abcdef', 'hex');
  writeFileDurably(paths.update, '{}', platform);
  expect(events()).toEqual([
    'fsync update.json.tmp-0123456789abcdef',
    'rename update.json.tmp-0123456789abcdef update.json',
    'fsync .',
  ]);
});

test('a durable write never opens a file or link already at its temporary name', () => {
  recorded.random = Buffer.from('0123456789abcdef', 'hex');
  const target = join(scratch, 'elsewhere');
  writeFileSync(target, 'not the update record');
  symlinkSync(target, `${paths.update}.tmp-0123456789abcdef`);
  expect(() => writeFileDurably(paths.update, '{}', platform)).toThrow(/EEXIST/);
  expect(readFileSync(target, 'utf8')).toBe('not the update record');
});

test('making a state folder flushes the folder above each new one, and the state folder after its own', () => {
  prepareStateFolder(join(scratch, 'made', 'state'), uid, platform, () => {});
  expect(events()).toEqual([
    'mkdir ../made',
    'fsync ..',
    'mkdir ../made/state',
    'fsync ../made',
    'mkdir ../made/state/moved-aside',
    'mkdir ../made/state/incoming',
    'mkdir ../made/state/staged',
    'fsync ../made/state',
  ]);
});

test('a first start flushes the new log and the state folder before the rename, and the state folder after it', () => {
  open();
  expect(events()).toEqual([
    'mkdir log.next',
    'fsync log.next',
    'fsync .',
    'rename log.next log',
    'fsync .',
  ]);
});

test('a move aside flushes each folder it changes, in the documented order', () => {
  mkdirSync(paths.logFolder, { mode: 0o700 });
  writeFileSync(paths.log, 'not a database '.repeat(100));
  events();
  open();
  expect(events()).toEqual([
    `mkdir moved-aside/${movedName}`,
    'fsync moved-aside',
    'mkdir log.next',
    'fsync log.next',
    'fsync .',
    `rename log moved-aside/${movedName}`,
    'fsync moved-aside',
    'fsync .',
    'rename log.next log',
    'fsync .',
  ]);
});

test('recovery that finishes a swap flushes the state folder after the rename', () => {
  open();
  closeAll();
  mkdirSync(paths.nextLogFolder);
  writeFileSync(join(paths.nextLogFolder, 'agent.db'), readFileSync(paths.log));
  rmSync(paths.logFolder, { recursive: true });
  events();
  open();
  expect(events().slice(0, 2)).toEqual(['rename log.next log', 'fsync .']);
});

test('recovery that removes an unfinished log.next flushes the state folder after the removal', () => {
  open();
  closeAll();
  mkdirSync(paths.nextLogFolder);
  events();
  open();
  expect(events().slice(0, 2)).toEqual(['rm log.next', 'fsync .']);
});

test('recovery that removes an empty moved-aside folder flushes moved-aside after it', () => {
  open();
  closeAll();
  mkdirSync(join(paths.movedAside, 'left-by-a-crash'));
  events();
  open();
  expect(events()).toEqual([`rmdir moved-aside/left-by-a-crash`, 'fsync moved-aside']);
});
