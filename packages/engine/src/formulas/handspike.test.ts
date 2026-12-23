import {
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { sha256 } from '../capture/files.js';
import type { Executor } from '../executor/executor.js';
import { scriptedExecutor } from '../executor/scripted.js';
import { recheckOf, recordOf } from '../formula/drift-testing.js';
import { operation } from '../formula/formula.js';
import type { Operation } from '../formula/formula.js';
import { runOperations } from '../formula/run.js';
import { handspikeBinary } from './handspike.js';
import type { BinaryInputs } from './handspike.js';
import { builtInFormulas } from './index.js';

const home = () => makeScratchDirectory('binary');

function run(dir: string, ops: Operation[], wrap: (e: Executor) => Executor = (e) => e) {
  return runOperations(
    {
      executor: wrap(scriptedExecutor(dir, {})),
      formulas: builtInFormulas,
      backupDir: join(dir, 'backups'),
      secrets: [],
      starting: async () => {},
    },
    ops,
  );
}

/** A build in the home folder, and the operation that installs it to `~/.local/bin/handspike`. */
function fixture(build: string | null = 'binary-v1', overrides: Partial<BinaryInputs> = {}) {
  const dir = home();
  const source = join(dir, 'build/handspike');
  if (build !== null) {
    mkdirSync(join(dir, 'build'));
    writeFileSync(source, build);
  }
  const target = join(dir, '.local/bin/handspike');
  const op = operation(handspikeBinary, {
    path: '~/.local/bin/handspike',
    source,
    sha256: sha256('binary-v1'),
    mode: 0o755,
    ...overrides,
  });
  return { dir, source, target, op };
}

/** Reads of `source` after the first `after` return `bytes` instead. */
const swapSource =
  (source: string, after: number, bytes: string) =>
  (e: Executor): Executor => {
    let reads = 0;
    return {
      ...e,
      readFile: async (p) => {
        if (p === source && ++reads > after) {
          return new TextEncoder().encode(bytes);
        }
        return e.readFile(p);
      },
    };
  };

const putTarget = (dir: string, content: string, mode: number) => {
  mkdirSync(join(dir, '.local/bin'), { recursive: true });
  writeFileSync(join(dir, '.local/bin/handspike'), content);
  chmodSync(join(dir, '.local/bin/handspike'), mode);
};

test('handspike.binary is a user formula named for the path', () => {
  const { op } = fixture();
  expect(op.id).toBe('handspike.binary:~/.local/bin/handspike');
  expect(handspikeBinary.describe(op.inputs as BinaryInputs)).toBe(
    'install ~/.local/bin/handspike',
  );
  expect([handspikeBinary.privilege, handspikeBinary.version]).toEqual(['user', 2]);
  expect(() => fixture('x', { path: '/etc/handspike' })).toThrow();
  expect(() => fixture('x', { mode: 0o4755 })).toThrow();
  expect(() => fixture('x', { source: 'build/handspike' })).toThrow();
  expect(() => fixture('x', { sha256: sha256('binary-v1').toUpperCase() })).toThrow();
  expect(() => fixture('x', { sha256: '' })).toThrow();
});

test('a missing target is copied into place with the mode, and the check then holds', async () => {
  const { dir, target, op } = fixture();
  expect(await run(dir, [op])).toEqual([expect.objectContaining({ status: 'completed' })]);
  expect(readFileSync(target, 'utf8')).toBe('binary-v1');
  expect(statSync(target).mode & 0o777).toBe(0o755);
});

test('the right hash with the wrong mode fails the check, and apply fixes the mode', async () => {
  const { dir, target, op } = fixture();
  putTarget(dir, 'binary-v1', 0o644);
  const inputs = op.inputs as BinaryInputs;
  expect(
    handspikeBinary.check(inputs, { exists: true, sha256: sha256('binary-v1'), mode: 0o644 }, dir),
  ).toBe(false);
  expect(await run(dir, [op])).toEqual([expect.objectContaining({ status: 'completed' })]);
  expect(statSync(target).mode & 0o777).toBe(0o755);
  expect(readFileSync(target, 'utf8')).toBe('binary-v1');
});

test('the right hash and mode holds, and nothing is applied', async () => {
  const { dir, op } = fixture();
  putTarget(dir, 'binary-v1', 0o755);
  const inputs = op.inputs as BinaryInputs;
  expect(
    handspikeBinary.check(inputs, { exists: true, sha256: sha256('binary-v1'), mode: 0o755 }, dir),
  ).toBe(true);
  const before = statSync(join(dir, '.local/bin/handspike')).mtimeMs;
  const [result] = await run(dir, [op]);
  expect(result?.status).toBe('completed');
  expect(result?.detail).not.toContain('copied');
  expect(statSync(join(dir, '.local/bin/handspike')).mtimeMs).toBe(before);
});

test('a different old build is replaced', async () => {
  const { dir, target, op } = fixture();
  putTarget(dir, 'binary-v0', 0o755);
  const [result] = await run(dir, [op]);
  expect(result?.status).toBe('completed');
  expect(readFileSync(target, 'utf8')).toBe('binary-v1');
  // The build that was there is kept, and the detail says where.
  const saved = /backup in (\S+)/.exec(result?.detail ?? '')?.[1];
  expect(readFileSync((saved ?? '').replace('~', dir), 'utf8')).toBe('binary-v0');
});

test('a source whose hash is not the plan saw is an unknown shape, and the target is untouched', async () => {
  const { dir, target, op } = fixture('binary-v2');
  putTarget(dir, 'binary-v0', 0o700);
  const [result] = await run(dir, [op]);
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('changed since the plan');
  expect(readFileSync(target, 'utf8')).toBe('binary-v0');
  expect(statSync(target).mode & 0o777).toBe(0o700);
});

test('a missing source is an unknown shape, and the target is untouched', async () => {
  const { dir, target, op } = fixture(null);
  putTarget(dir, 'binary-v0', 0o755);
  const [result] = await run(dir, [op]);
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('no build');
  expect(readFileSync(target, 'utf8')).toBe('binary-v0');
});

test('a folder or a link at the target is an unknown shape, and is untouched', async () => {
  const folder = fixture();
  mkdirSync(join(folder.dir, '.local/bin/handspike'), { recursive: true });
  const [inFolder] = await run(folder.dir, [folder.op]);
  expect(inFolder?.status).toBe('failed');
  expect(inFolder?.detail).toContain('directory');
  expect(statSync(folder.target).isDirectory()).toBe(true);

  const link = fixture();
  mkdirSync(join(link.dir, '.local/bin'), { recursive: true });
  writeFileSync(join(link.dir, 'elsewhere'), 'binary-v1');
  symlinkSync(join(link.dir, 'elsewhere'), link.target);
  const [onLink] = await run(link.dir, [link.op]);
  expect(onLink?.status).toBe('failed');
  expect(onLink?.detail).toContain('symlink');
  expect(readFileSync(join(link.dir, 'elsewhere'), 'utf8')).toBe('binary-v1');
});

test('a copy that fails partway leaves the old target whole', async () => {
  const { dir, target, op } = fixture();
  putTarget(dir, 'binary-v0', 0o755);
  const [result] = await run(dir, [op], (e) => ({
    ...e,
    guardedChange: async () => {
      throw new Error('ENOSPC: no space left on device');
    },
  }));
  expect(result?.status).toBe('failed');
  expect(readFileSync(target, 'utf8')).toBe('binary-v0');
});

test('a build put at the target after the probe is not overwritten', async () => {
  const { dir, target, op } = fixture();
  putTarget(dir, 'binary-v0', 0o755);
  const [result] = await run(dir, [op], (e) => ({
    ...e,
    guardedChange: async (...args) => {
      writeFileSync(target, 'binary-mine');
      await e.guardedChange(...args);
    },
  }));
  expect(result).toMatchObject({ detail: expect.stringContaining('plan again'), status: 'failed' });
  expect(readFileSync(target, 'utf8')).toBe('binary-mine');
});

test('a source swapped after the probe is not copied, and the target is untouched', async () => {
  const { dir, source, target, op } = fixture();
  putTarget(dir, 'binary-v0', 0o755);
  const [result] = await run(dir, [op], swapSource(source, 1, 'binary-other'));
  expect(result?.status).toBe('failed');
  expect(readFileSync(target, 'utf8')).toBe('binary-v0');
});

test('a reached state holds when the build is missing or has changed since', async () => {
  const gone = fixture(null);
  putTarget(gone.dir, 'binary-v1', 0o755);
  expect((await run(gone.dir, [gone.op]))[0]?.status).toBe('completed');

  const rebuilt = fixture('binary-v2');
  putTarget(rebuilt.dir, 'binary-v1', 0o755);
  expect((await run(rebuilt.dir, [rebuilt.op]))[0]?.status).toBe('completed');
  expect(readFileSync(rebuilt.target, 'utf8')).toBe('binary-v1');
});

test('a rebuild between a successful apply and its verify does not fail the run', async () => {
  const { dir, source, target, op } = fixture();
  putTarget(dir, 'binary-v0', 0o755);
  // Reads of the source: probe, apply, then the verify probe, which must not read it.
  const [result] = await run(dir, [op], swapSource(source, 2, 'binary-v2'));
  expect(result?.status).toBe('completed');
  expect(readFileSync(target, 'utf8')).toBe('binary-v1');
});

test('the right bytes with a setuid bit do not hold, and apply clears the bit', async () => {
  const { dir, target, op } = fixture();
  putTarget(dir, 'binary-v1', 0o4755);
  const [result] = await run(dir, [op]);
  expect(result?.status).toBe('completed');
  expect(result?.detail).toContain('copied');
  expect(statSync(target).mode & 0o7777).toBe(0o755);
});

test('a mode other than 0o755 is checked exactly and applied', async () => {
  for (const start of [0o755, 0o777]) {
    const { dir, target, op } = fixture('binary-v1', { mode: 0o700 });
    putTarget(dir, 'binary-v1', start);
    const inputs = op.inputs as BinaryInputs;
    expect(
      handspikeBinary.check(
        inputs,
        { exists: true, sha256: sha256('binary-v1'), mode: start },
        dir,
      ),
    ).toBe(false);
    expect((await run(dir, [op]))[0]?.status).toBe('completed');
    expect(statSync(target).mode & 0o7777).toBe(0o700);
  }
});

test('a target that vanishes between stat and read is reported absent', async () => {
  const { dir, op } = fixture();
  putTarget(dir, 'binary-v1', 0o755);
  const executor = scriptedExecutor(dir, {});
  const target = join(dir, '.local/bin/handspike');
  const result = await handspikeBinary.probe(
    {
      executor: {
        ...executor,
        readFile: async (p: string) => (p === target ? null : executor.readFile(p)),
      },
    } as unknown as Parameters<typeof handspikeBinary.probe>[0],
    op.inputs as BinaryInputs,
  );
  expect(result).toEqual({ known: true, found: { exists: false } });
});

// --- drift ---------------------------------------------------------------------------

test('handspike.binary keeps the target, its hash, and its mode, and re-checks only the target', async () => {
  const { dir, source, target } = fixture();
  const inputs = {
    path: '~/.local/bin/handspike',
    source,
    sha256: sha256('binary-v1'),
    mode: 0o755,
  };
  const recorded = recordOf(handspikeBinary, inputs, { exists: true, sha256: '', mode: 0o755 });
  expect(recorded).toEqual({
    path: '~/.local/bin/handspike',
    sha256: sha256('binary-v1'),
    mode: 0o755,
  });
  mkdirSync(join(dir, '.local/bin'), { recursive: true });
  writeFileSync(target, 'binary-v1');
  chmodSync(target, 0o755);
  // The build is gone: that is not drift, and nothing reads it.
  rmSync(source);
  const executor = scriptedExecutor(dir);
  expect((await recheckOf(handspikeBinary, executor, recorded)).outcome).toBe('holds');
  writeFileSync(target, 'binary-v2');
  expect((await recheckOf(handspikeBinary, executor, recorded)).outcome).toBe('drifted');
});
