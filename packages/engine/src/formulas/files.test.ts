import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import fs from 'node:fs/promises';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test, vi } from 'vite-plus/test';

import { sha256 } from '../capture/files.js';
import { scriptedExecutor } from '../executor/scripted.js';
import type { ScriptedProgram } from '../executor/scripted.js';
import { recheckOf, recordOf } from '../formula/drift-testing.js';
import { operation } from '../formula/formula.js';
import type { Operation } from '../formula/formula.js';
import { runOperations } from '../formula/run.js';
import { filesFile, filesLink } from './files.js';
import type { FileInputs } from './files.js';
import { builtInFormulas } from './index.js';

const home = () => makeScratchDirectory('files');

function run(dir: string, ops: Operation[], programs: Record<string, ScriptedProgram> = {}) {
  const executor = scriptedExecutor(dir, programs);
  return {
    executor,
    results: runOperations(
      {
        executor,
        formulas: builtInFormulas,
        backupDir: join(dir, 'backups'),
        secrets: [],
        starting: async () => {},
      },
      ops,
    ),
  };
}

const write = (inputs: Partial<FileInputs> & { path: string; content: string }): Operation =>
  operation(filesFile, { replaces: null, ...inputs });

test('files.file is a user formula named for the path, described as a write', () => {
  const op = write({ path: '~/.zshrc', content: 'x' });
  expect(op.id).toBe('files.file:~/.zshrc');
  expect(filesFile.describe(op.inputs as FileInputs)).toBe('write ~/.zshrc');
  expect([filesFile.privilege, filesFile.version]).toEqual(['user', 4]);
  expect(() => operation(filesFile, { path: '/etc/x', content: '', replaces: null })).toThrow();
});

test('a mode is permission bits only: one above 0o777, such as setuid, is rejected', () => {
  expect(() => write({ path: '~/tool', content: '', mode: 0o4755 })).toThrow();
  expect(() => write({ path: '~/tool', content: '', mode: 0o1000 })).toThrow();
  expect(write({ path: '~/tool', content: '', mode: 0o777 }).inputs).toMatchObject({ mode: 0o777 });
});

test('a new file is written 0o644 and nothing is backed up', async () => {
  const dir = home();
  const { results } = run(dir, [write({ path: '~/.config/a/b.conf', content: 'new\n' })]);
  expect(await results).toEqual([
    expect.objectContaining({ status: 'completed', operation: 'write ~/.config/a/b.conf' }),
  ]);
  expect(readFileSync(join(dir, '.config/a/b.conf'), 'utf8')).toBe('new\n');
  expect(statSync(join(dir, '.config/a/b.conf')).mode & 0o777).toBe(0o644);
  expect(existsSync(join(dir, 'backups'))).toBe(false);
});

test('the file the plan saw is replaced, keeping its mode, and backed up', async () => {
  const dir = home();
  writeFileSync(join(dir, '.zshrc'), 'old\n');
  chmodSync(join(dir, '.zshrc'), 0o600);
  const [result] = await run(dir, [
    write({ path: '~/.zshrc', content: 'new\n', replaces: sha256('old\n') }),
  ]).results;
  expect(result).toMatchObject({ status: 'completed' });
  expect(result?.detail).toContain('backup in ~/backups/home/.zshrc');
  expect(readFileSync(join(dir, '.zshrc'), 'utf8')).toBe('new\n');
  expect(statSync(join(dir, '.zshrc')).mode & 0o777).toBe(0o600);
  expect(readFileSync(join(dir, 'backups/home/.zshrc'), 'utf8')).toBe('old\n');
});

test('a file that already holds the content completes with nothing written', async () => {
  const dir = home();
  writeFileSync(join(dir, '.zshrc'), 'same');
  const before = lstatSync(join(dir, '.zshrc')).ino;
  const [result] = await run(dir, [write({ path: '~/.zshrc', content: 'same' })]).results;
  expect(result).toMatchObject({ status: 'completed', detail: 'already holds' });
  expect(lstatSync(join(dir, '.zshrc')).ino).toBe(before);
});

test('a given mode is part of the check, and is set on a file whose content already matches', async () => {
  const dir = home();
  writeFileSync(join(dir, 'tool'), '#!/bin/sh\n');
  chmodSync(join(dir, 'tool'), 0o644);
  const [result] = await run(dir, [
    write({ path: '~/tool', content: '#!/bin/sh\n', mode: 0o755, replaces: sha256('#!/bin/sh\n') }),
  ]).results;
  expect(result?.status).toBe('completed');
  expect(statSync(join(dir, 'tool')).mode & 0o777).toBe(0o755);
});

test('a file changed since the plan is an unknown shape, and is left alone', async () => {
  const dir = home();
  writeFileSync(join(dir, '.zshrc'), 'edited meanwhile\n');
  const [result] = await run(dir, [
    write({ path: '~/.zshrc', content: 'new\n', replaces: sha256('old\n') }),
  ]).results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('changed since the plan');
  expect(result?.detail).toContain(sha256('edited meanwhile\n'));
  expect(readFileSync(join(dir, '.zshrc'), 'utf8')).toBe('edited meanwhile\n');
});

test('a file where the plan saw none is changed since the plan too', async () => {
  const dir = home();
  writeFileSync(join(dir, '.zshrc'), 'appeared\n');
  const [result] = await run(dir, [write({ path: '~/.zshrc', content: 'new\n' })]).results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('changed since the plan');
});

test('a file that a step earlier in the run may create is backed up and replaced', async () => {
  const dir = home();
  writeFileSync(join(dir, '.zshrc'), 'from the step\n');
  const [result] = await run(dir, [write({ path: '~/.zshrc', content: 'new\n', mayAppear: true })])
    .results;
  expect(result).toMatchObject({ status: 'completed' });
  expect(result?.detail).toContain('backup in ~/backups/home/.zshrc');
  expect(readFileSync(join(dir, '.zshrc'), 'utf8')).toBe('new\n');
  expect(readFileSync(join(dir, 'backups/home/.zshrc'), 'utf8')).toBe('from the step\n');
  // When the step leaves nothing there, the file is written as new.
  const empty = home();
  const [written] = await run(empty, [
    write({ path: '~/.zshrc', content: 'new\n', mayAppear: true }),
  ]).results;
  expect(written).toMatchObject({ status: 'completed' });
  expect(readFileSync(join(empty, '.zshrc'), 'utf8')).toBe('new\n');
});

test('a write over an executable file a step created makes it non-executable, as a planned write does', async () => {
  const dir = home();
  writeFileSync(join(dir, 'run.sh'), 'from the step\n');
  chmodSync(join(dir, 'run.sh'), 0o755);
  const [result] = await run(dir, [write({ path: '~/run.sh', content: 'new\n', mayAppear: true })])
    .results;
  expect(result).toMatchObject({ status: 'completed' });
  expect(statSync(join(dir, 'run.sh')).mode & 0o777).toBe(0o644);
  // A file the step created without the executable bit keeps its permissions.
  const quiet = home();
  writeFileSync(join(quiet, 'conf'), 'from the step\n');
  chmodSync(join(quiet, 'conf'), 0o600);
  await run(quiet, [write({ path: '~/conf', content: 'new\n', mayAppear: true })]).results;
  expect(statSync(join(quiet, 'conf')).mode & 0o777).toBe(0o600);
});

test('a file a step created with the declared bytes but executable is still made non-executable', async () => {
  const dir = home();
  writeFileSync(join(dir, 'run.sh'), 'new\n');
  chmodSync(join(dir, 'run.sh'), 0o755);
  const [result] = await run(dir, [write({ path: '~/run.sh', content: 'new\n', mayAppear: true })])
    .results;
  expect(result?.status).toBe('completed');
  expect(result?.detail).not.toBe('already holds');
  expect(statSync(join(dir, 'run.sh')).mode & 0o777).toBe(0o644);
  // The same bytes without the executable bit already hold.
  const quiet = home();
  writeFileSync(join(quiet, 'conf'), 'new\n');
  chmodSync(join(quiet, 'conf'), 0o600);
  const [held] = await run(quiet, [write({ path: '~/conf', content: 'new\n', mayAppear: true })])
    .results;
  expect(held?.detail).toBe('already holds');
  expect(statSync(join(quiet, 'conf')).mode & 0o777).toBe(0o600);
});

test('only a write that expects nothing there accepts what a step may create', () => {
  expect(() =>
    write({ path: '~/.zshrc', content: 'new\n', replaces: sha256('old\n'), mayAppear: true }),
  ).toThrow();
});

test('a link that a step earlier in the run may displace replaces what it finds, backed up', async () => {
  const dir = home();
  writeFileSync(join(dir, 'current'), 'from the step\n');
  const [result] = await run(dir, [
    operation(filesLink, { path: '~/current', target: '~/real', replaces: null, mayAppear: true }),
  ]).results;
  expect(result).toMatchObject({ status: 'completed' });
  expect(lstatSync(join(dir, 'current')).isSymbolicLink()).toBe(true);
  expect(readFileSync(join(dir, 'backups/home/current'), 'utf8')).toBe('from the step\n');
});

test('a file deleted since the plan is changed since the plan, and nothing is written', async () => {
  const dir = home();
  const [result] = await run(dir, [
    write({ path: '~/.zshrc', content: 'new\n', replaces: sha256('old\n') }),
  ]).results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('changed since the plan: deleted');
  expect(existsSync(join(dir, '.zshrc'))).toBe(false);
});

test('an existing file keeps only its permission bits, not setuid, setgid, or sticky', async () => {
  const dir = home();
  writeFileSync(join(dir, 'tool'), 'old\n');
  chmodSync(join(dir, 'tool'), 0o4755);
  const [result] = await run(dir, [
    write({ path: '~/tool', content: 'new\n', replaces: sha256('old\n') }),
  ]).results;
  expect(result?.status).toBe('completed');
  expect(statSync(join(dir, 'tool')).mode & 0o7777).toBe(0o755);
});

test('an unexpected link and a folder both stop the write', async () => {
  const dir = home();
  writeFileSync(join(dir, 'real'), 'x');
  symlinkSync(join(dir, 'real'), join(dir, 'link'));
  mkdirSync(join(dir, 'folder'));
  const results = await run(dir, [
    write({ path: '~/link', content: 'new', replaces: sha256('x') }),
    write({ path: '~/folder', content: 'new' }),
  ]).results;
  expect(results.map((r) => r.status)).toEqual(['failed', 'failed']);
  expect(results[0]?.detail).toContain('changed since the plan');
  expect(results[0]?.detail).toContain(sha256(join(dir, 'real')));
  expect(results[1]?.detail).toContain('directory');
  expect(lstatSync(join(dir, 'link')).isSymbolicLink()).toBe(true);
  expect(readFileSync(join(dir, 'real'), 'utf8')).toBe('x');
});

test('content with a syntax is checked by that shell first, and a rejection writes nothing', async () => {
  const dir = home();
  const { executor, results } = run(
    dir,
    [
      write({ path: '~/.bashrc', content: 'if then fi', syntax: 'bash' }),
      write({ path: '~/.zshrc', content: 'ok', syntax: 'zsh' }),
    ],
    {
      bash: () => ({ code: 2, stdout: '', stderr: 'line 1\nbash: syntax error near fi' }),
      zsh: (_args, options) => ({ code: options?.input === 'ok' ? 0 : 1, stdout: '', stderr: '' }),
    },
  );
  const [bash, zsh] = await results;
  expect(bash?.status).toBe('failed');
  expect(bash?.detail).toContain('bash -n rejected it');
  expect(bash?.detail).toContain('syntax error near fi');
  expect(existsSync(join(dir, '.bashrc'))).toBe(false);
  expect(zsh?.status).toBe('completed');
  expect(executor.calls).toEqual([
    ['bash', '-n'],
    ['zsh', '-n'],
  ]);
});

test('a syntax whose shell is not installed fails the write', async () => {
  const dir = home();
  const [result] = await run(dir, [write({ path: '~/.zshrc', content: 'x', syntax: 'zsh' })])
    .results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('zsh is not installed');
});

/** A home two folders below a fresh temporary folder, so a `..` in a test lands inside it. */
function nodeHome(): string {
  const dir = join(home(), 'node', 'home');
  mkdirSync(dir, { recursive: true });
  return dir;
}

test('a file written as ~/f/ and then as ~/f in one run is one file, backed up once as it was before the run', async () => {
  const dir = nodeHome();
  writeFileSync(join(dir, 'f'), 'precious');
  const results = await run(dir, [
    write({ path: '~/f/', content: 'one', replaces: sha256('precious') }),
    write({ path: '~/f', content: 'two', replaces: sha256('one') }),
  ]).results;
  expect(results.map((r) => r.status)).toEqual(['completed', 'completed']);
  expect(readFileSync(join(dir, 'f'), 'utf8')).toBe('two');
  expect(readFileSync(join(dir, 'backups/home/f'), 'utf8')).toBe('precious');
});

test('a path with a .. part fails with the path error, and nothing is written', async () => {
  const dir = nodeHome();
  mkdirSync(join(dir, 'a'));
  const [result] = await run(dir, [write({ path: '~/a/../f', content: 'x' })]).results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toMatch(/^EINVAL: .* has a \.\. part$/);
  expect(existsSync(join(dir, 'f'))).toBe(false);
  expect(existsSync(join(dir, 'backups'))).toBe(false);
});

test('with a home given with a trailing slash, the backup is reported as ~/', async () => {
  const dir = nodeHome();
  writeFileSync(join(dir, 'f'), 'precious');
  const [result] = await run(`${dir}/`, [
    write({ path: '~/f', content: 'one', replaces: sha256('precious') }),
  ]).results;
  expect(result?.status).toBe('completed');
  expect(result?.detail).toBe('wrote 3 bytes; backup in ~/backups/home/f');
});

test('a file created during the syntax check survives the planned write', async () => {
  const dir = nodeHome();
  const [result] = await run(dir, [write({ path: '~/g', content: 'planned', syntax: 'zsh' })], {
    zsh: () => {
      writeFileSync(join(dir, 'g'), 'written meanwhile');
      return { code: 0, stdout: '', stderr: '' };
    },
  }).results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('changed since the plan');
  expect(readFileSync(join(dir, 'g'), 'utf8')).toBe('written meanwhile');
  expect(existsSync(join(dir, 'backups/home/g'))).toBe(false);
});

test('a backup never commits a different file opened briefly while the original returns', async () => {
  const dir = home();
  const file = join(dir, 'file');
  const original = join(dir, 'original');
  writeFileSync(file, 'original');
  const open = fs.open;
  let swapped = false;
  const { results } = run(
    dir,
    [write({ path: '~/file', content: 'new', replaces: sha256('original'), syntax: 'zsh' })],
    {
      zsh: () => {
        // The probe is done. At the next open, swap the original back before the reader
        // gets its handle. A second path check alone would accept the wrong backup.
        const spy = vi.spyOn(fs, 'open').mockImplementation(async (path, flags, mode) => {
          if (path !== file || swapped) {
            return open(path, flags, mode);
          }
          swapped = true;
          renameSync(file, original);
          writeFileSync(file, 'during backup');
          const handle = await open(path, flags, mode);
          renameSync(original, file);
          return handle;
        });
        onTestFinished(() => spy.mockRestore());
        return { code: 0, stdout: '', stderr: '' };
      },
    },
  );
  const [result] = await results;
  expect(swapped).toBe(true);
  expect(result).toMatchObject({ status: 'failed', detail: expect.stringContaining('plan again') });
  expect(readFileSync(file, 'utf8')).toBe('original');
  expect(existsSync(join(dir, 'backups/home/file'))).toBe(false);
});

test('a refused removal keeps its verified backup for a later change at the same path', async () => {
  const dir = home();
  const path = join(dir, 'entry');
  writeFileSync(path, 'original');
  const save = join(dir, 'save');
  symlinkSync('missing', save);
  const rename = fs.rename;
  let first = true;
  const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (first && from === path) {
      first = false;
      renameSync(save, path);
    }
    await rename(from, to);
  });
  onTestFinished(() => spy.mockRestore());
  const results = await run(dir, [
    operation(filesFile, { path: '~/entry', state: 'absent', replaces: sha256('original') }),
    write({ path: '~/entry/', content: 'new', replaces: { targetHash: sha256('missing') } }),
  ]).results;
  expect(results[0]).toMatchObject({
    status: 'failed',
    detail: expect.stringContaining('plan again'),
  });
  expect(results[1]).toMatchObject({
    status: 'completed',
    detail: expect.stringContaining('backup in ~/backups/home/entry'),
  });
  expect(readFileSync(join(dir, 'backups/home/entry'), 'utf8')).toBe('original');
  expect(readFileSync(path, 'utf8')).toBe('new');
});

test('a file created and then changed under another spelling in the same run stays absent from the backup', async () => {
  const dir = home();
  const results = await run(dir, [
    write({ path: '~/f/', content: 'first' }),
    write({ path: '~/f', content: 'second', replaces: sha256('first') }),
  ]).results;
  expect(results.map(({ status }) => status)).toEqual(['completed', 'completed']);
  expect(readFileSync(join(dir, 'f'), 'utf8')).toBe('second');
  expect(existsSync(join(dir, 'backups/home/f'))).toBe(false);
});

test('a file that starts with a byte order mark is the file the plan saw, and is replaced', async () => {
  const dir = home();
  writeFileSync(join(dir, 'bom.txt'), '\uFEFFold');
  const [result] = await run(dir, [
    write({ path: '~/bom.txt', content: 'new', replaces: sha256('\uFEFFold') }),
  ]).results;
  expect(result?.status).toBe('completed');
  expect(readFileSync(join(dir, 'bom.txt'), 'utf8')).toBe('new');
});

test('a new file with a mode is written with that mode', async () => {
  const dir = home();
  const { results } = run(dir, [
    write({ path: '~/bin/tool', content: '#!/bin/sh\n', mode: 0o755 }),
  ]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  expect(statSync(join(dir, 'bin/tool')).mode & 0o777).toBe(0o755);
});

test('a file that is not valid UTF-8 is the file the plan saw, by the hash capture gave it, and is replaced', async () => {
  const dir = home();
  // `caf\u00e9` as Latin-1: its last letter is one byte, 233, which is not valid UTF-8.
  const latin1 = Buffer.from([99, 97, 102, 233, 10]);
  writeFileSync(join(dir, '.zshrc'), latin1);
  // Capture hashes the bytes on disk, which is what the plan's `replaces` carries.
  const { results } = run(dir, [
    write({ path: '~/.zshrc', content: 'new\n', replaces: sha256(latin1) }),
  ]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  expect(readFileSync(join(dir, '.zshrc'), 'utf8')).toBe('new\n');
  expect(readFileSync(join(dir, 'backups/home/.zshrc')).equals(latin1)).toBe(true);
});

// --- drift ---------------------------------------------------------------------------

test('files.file keeps the hash and declared bits of the content, never the content', () => {
  const inputs: FileInputs = {
    path: '~/.zshrc',
    content: 'export TOKEN=example-secret-value\n',
    mode: 0o600,
    replaces: null,
    syntax: 'zsh',
  };
  const recorded = recordOf(filesFile, inputs, { exists: true, sha256: '', mode: 0o600 });
  expect(recorded).toEqual({
    path: '~/.zshrc',
    sha256: sha256('export TOKEN=example-secret-value\n'),
    mode: 0o600,
  });
  expect(recordOf(filesFile, { ...inputs, mode: undefined }, { exists: false })).toEqual({
    path: '~/.zshrc',
    sha256: sha256('export TOKEN=example-secret-value\n'),
  });
});

test('files.file holds while the file is as written, and a hand edit, a chmod, or a removal is drift', async () => {
  const dir = home();
  const path = join(dir, '.zshrc');
  writeFileSync(path, 'echo hi\n');
  chmodSync(path, 0o644);
  const executor = scriptedExecutor(dir);
  const recorded = recordOf(
    filesFile,
    { path: '~/.zshrc', content: 'echo hi\n', mode: 0o644, replaces: 'anything' },
    { exists: true, sha256: '', mode: 0o644 },
  );
  expect((await recheckOf(filesFile, executor, recorded)).outcome).toBe('holds');
  chmodSync(path, 0o755);
  expect((await recheckOf(filesFile, executor, recorded)).outcome).toBe('drifted');
  chmodSync(path, 0o644);
  writeFileSync(path, 'echo bye\n');
  expect((await recheckOf(filesFile, executor, recorded)).outcome).toBe('drifted');
  rmSync(path);
  expect((await recheckOf(filesFile, executor, recorded)).outcome).toBe('drifted');
  mkdirSync(path);
  expect((await recheckOf(filesFile, executor, recorded)).outcome).toBe('unrecognized');
});

test('a write operation refuses permissions that would prevent verification', () => {
  expect(() => write({ path: '~/a', content: 'text', mode: 0o377 })).toThrow();
  expect(write({ path: '~/a', content: 'text', mode: 0o400 }).inputs).toMatchObject({
    mode: 0o400,
  });
});
