import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { applicationDirectory } from '@loomcli/core';
import { beforeEach, expect, test } from 'vite-plus/test';

import {
  agentStatePaths,
  judgeAncestor,
  lockStateFolder,
  prepareStateFolder,
  removeLeftovers,
  StateFolderLockedError,
  stateFolderFrom,
  UnsafeStateFolderError,
} from './folder.js';

const uid = process.getuid?.() ?? 0;
const platform = process.platform;
let scratch = '';
let warnings: string[] = [];
const warn = (message: string): void => {
  warnings.push(message);
};

const modeOf = (path: string): number => statSync(path).mode & 0o7777;

beforeEach(() => {
  scratch = makeScratchDirectory('agent-folder');
  warnings = [];
});

test('it makes the missing folders down to the state folder, each at mode 0700', () => {
  const folder = join(scratch, 'made', 'state');
  const paths = prepareStateFolder(folder, uid, platform, warn);
  expect(paths).toEqual(agentStatePaths(folder));
  expect(modeOf(join(scratch, 'made'))).toBe(0o700);
  expect(modeOf(folder)).toBe(0o700);
  for (const sub of [paths.movedAside, paths.incoming, paths.staged]) {
    expect(modeOf(sub)).toBe(0o700);
  }
  expect(warnings).toEqual([]);
});

test('the paths are built from the resolved folder, not the link given', () => {
  const real = join(scratch, 'real');
  mkdirSync(real, { mode: 0o700 });
  symlinkSync(real, join(scratch, 'link'));
  expect(prepareStateFolder(join(scratch, 'link'), uid, platform, warn).folder).toBe(real);
});

test('an existing state folder of its own at 0755 is closed to 0700', () => {
  const folder = join(scratch, 'state');
  mkdirSync(folder);
  chmodSync(folder, 0o755);
  prepareStateFolder(folder, uid, platform, warn);
  expect(modeOf(folder)).toBe(0o700);
});

test('a state folder writable by its group is refused and left as it is', () => {
  const folder = join(scratch, 'state');
  mkdirSync(folder);
  chmodSync(folder, 0o770);
  expect(() => prepareStateFolder(folder, uid, platform, warn)).toThrow(UnsafeStateFolderError);
  expect(modeOf(folder)).toBe(0o770);
  expect(readdirSync(folder)).toEqual([]);
});

test('a state folder that is a file is refused', () => {
  const folder = join(scratch, 'state');
  writeFileSync(folder, '');
  expect(() => prepareStateFolder(folder, uid, platform, warn)).toThrow(UnsafeStateFolderError);
});

test('a folder above it that its own account owns has its group and other write bits cleared, with a warning', () => {
  const above = join(scratch, 'shared');
  mkdirSync(above);
  chmodSync(above, 0o777);
  prepareStateFolder(join(above, 'state'), uid, platform, warn);
  expect(modeOf(above)).toBe(0o755);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain(above);
});

test('the default state folder sits below the folder Loom records its install in, so the 0775 folder Loom made is closed, not refused', () => {
  const home = join(scratch, 'home');
  const host = { cwd: scratch, env: { HOME: home }, home, platform: 'linux' } as const;
  const record = applicationDirectory('installation', 'handspike-agent', host);
  if (!('path' in record)) {
    throw new Error('Loom resolved no install record folder.');
  }
  // Loom makes its record folder before the Agent first runs; under umask 0002 it comes out 0775.
  const application = dirname(record.path);
  mkdirSync(record.path, { recursive: true });
  chmodSync(application, 0o775);
  const folder = stateFolderFrom(host, undefined, 'default');
  expect(folder).toBe(join(home, '.local', 'state', 'handspike-agent', 'state'));
  prepareStateFolder(folder, uid, platform, warn);
  expect(modeOf(application)).toBe(0o755);
  expect(modeOf(folder)).toBe(0o700);
});

test('a folder above it that another account owns is refused', () => {
  const otherAccount = uid + 1;
  expect(() => prepareStateFolder(join(scratch, 'state'), otherAccount, platform, warn)).toThrow(
    UnsafeStateFolderError,
  );
});

test('a folder above it owned by root passes when no group or other can write it, or it is sticky', () => {
  const directory = 0o040_000;
  expect(judgeAncestor({ mode: directory | 0o755, uid: 0 }, 501)).toBe('pass');
  expect(judgeAncestor({ mode: directory | 0o1777, uid: 0 }, 501)).toBe('pass');
  expect(judgeAncestor({ mode: directory | 0o775, uid: 0 }, 501)).toBe('refuse');
  expect(judgeAncestor({ mode: directory | 0o757, uid: 0 }, 501)).toBe('refuse');
});

test('a folder above it is judged by its owner', () => {
  const directory = 0o040_000;
  expect(judgeAncestor({ mode: directory | 0o755, uid: 501 }, 501)).toBe('pass');
  expect(judgeAncestor({ mode: directory | 0o775, uid: 501 }, 501)).toBe('close');
  expect(judgeAncestor({ mode: directory | 0o1777, uid: 501 }, 501)).toBe('close');
  expect(judgeAncestor({ mode: directory | 0o755, uid: 502 }, 501)).toBe('refuse');
});

test('an incoming folder that is a link is refused, so clearing it never reaches outside', () => {
  const folder = join(scratch, 'state');
  mkdirSync(folder, { mode: 0o700 });
  mkdirSync(join(scratch, 'elsewhere'));
  symlinkSync(join(scratch, 'elsewhere'), join(folder, 'incoming'));
  expect(() => prepareStateFolder(folder, uid, platform, warn)).toThrow(UnsafeStateFolderError);
});

test('a staged folder writable by others is refused', () => {
  const folder = join(scratch, 'state');
  mkdirSync(join(folder, 'staged'), { mode: 0o700, recursive: true });
  chmodSync(join(folder, 'staged'), 0o707);
  expect(() => prepareStateFolder(folder, uid, platform, warn)).toThrow(UnsafeStateFolderError);
});

test('the lock refuses a second holder in the process, and is taken again once released', () => {
  const paths = prepareStateFolder(join(scratch, 'state'), uid, platform, warn);
  const lock = lockStateFolder(paths);
  expect(modeOf(paths.lock)).toBe(0o600);
  expect(() => lockStateFolder(paths)).toThrow(StateFolderLockedError);
  lock.release();
  // The lock file a previous holder left is taken as it is.
  const again = lockStateFolder(paths);
  again.release();
});

test('a lock file left open to other accounts is closed to mode 0600', () => {
  const paths = prepareStateFolder(join(scratch, 'state'), uid, platform, warn);
  writeFileSync(paths.lock, '', { mode: 0o644 });
  chmodSync(paths.lock, 0o644);
  lockStateFolder(paths).release();
  expect(modeOf(paths.lock)).toBe(0o600);
});

// Runs a second process that tries to take the lock, and gives what it printed.
async function lockFromAnotherProcess(lockFolder: string): Promise<string> {
  const script = join(scratch, 'take-lock.ts');
  writeFileSync(
    script,
    [
      `import { agentStatePaths, lockStateFolder } from ${JSON.stringify(join(import.meta.dirname, 'folder.ts'))};`,
      `try { lockStateFolder(agentStatePaths(${JSON.stringify(lockFolder)})); console.log('locked'); }`,
      `catch (error) { console.log(error instanceof Error ? error.name : 'unknown'); }`,
    ].join('\n'),
  );
  const child = Bun.spawn([process.execPath, script], {
    env: { HOME: scratch, PATH: dirname(process.execPath), XDG_CONFIG_HOME: scratch },
    stderr: 'pipe',
    stdout: 'pipe',
  });
  await child.exited;
  return (await new Response(child.stdout).text()).trim();
}

test('a second process is refused the lock on a lock file a previous run left', async () => {
  const paths = prepareStateFolder(join(scratch, 'state'), uid, platform, warn);
  lockStateFolder(paths).release();
  const lock = lockStateFolder(paths);
  try {
    expect(await lockFromAnotherProcess(paths.folder)).toBe('StateFolderLockedError');
  } finally {
    lock.release();
  }
  expect(await lockFromAnotherProcess(paths.folder)).toBe('locked');
});

test('a restart removes leftover temporary files beside durable state', () => {
  const paths = prepareStateFolder(join(scratch, 'state'), uid, platform, warn);
  for (const name of [
    'credentials.json',
    'credentials.json.tmp-0123abcd',
    'update.json.tmp-89ef',
    'capture-scope.json.tmp-4d2c',
    'check-in-interval.json.tmp-77aa',
    'inventory-sequence.json.tmp-12ab',
    'pairing-request.json.tmp-5e6f',
    'other.tmp-1',
  ]) {
    writeFileSync(join(paths.folder, name), '{}');
  }
  removeLeftovers(paths);
  expect(existsSync(join(paths.folder, 'credentials.json'))).toBe(true);
  expect(existsSync(join(paths.folder, 'other.tmp-1'))).toBe(true);
  expect(existsSync(join(paths.folder, 'credentials.json.tmp-0123abcd'))).toBe(false);
  expect(existsSync(join(paths.folder, 'update.json.tmp-89ef'))).toBe(false);
  expect(existsSync(join(paths.folder, 'capture-scope.json.tmp-4d2c'))).toBe(false);
  expect(existsSync(join(paths.folder, 'check-in-interval.json.tmp-77aa'))).toBe(false);
  expect(existsSync(join(paths.folder, 'inventory-sequence.json.tmp-12ab'))).toBe(false);
  expect(existsSync(join(paths.folder, 'pairing-request.json.tmp-5e6f'))).toBe(false);
  expect(paths.checkInInterval).toBe(join(paths.folder, 'check-in-interval.json'));
});
