import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, describe, expect, test } from 'vite-plus/test';

import { checkScript, hashProgram, installScript } from './programs.js';

// The fixed programs run here, as the login account and root run them on a far machine, with the
// test's own account standing in for root as the owner the installed copy must have.

const system = process.platform === 'darwin' ? 'darwin' : 'linux';
const { uid, gid } = userInfo();
const build = '#!/bin/sh\necho build\n';
const buildSha256 = createHash('sha256').update(build).digest('hex');

let scratch = '';

beforeEach(() => {
  // Real path, so that no link above the scratch folder stands in the chain the scripts check.
  scratch = realpathSync(makeScratchDirectory('ssh-programs'));
});

async function runSh(
  script: string,
  args: readonly string[],
  input?: string,
): Promise<{ code: number; stdout: string }> {
  const child = Bun.spawn(['sh', '-c', script, 'sh', ...args], {
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
    stderr: 'ignore',
    stdin: input === undefined ? 'ignore' : new Blob([input]),
    stdout: 'pipe',
  });
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { code, stdout: stdout.trim() };
}

/** What the check prints for the copy `handspike-agent` in the folder, owned by `owner`. */
async function check(folder: string, owner = uid, mode = '0755'): Promise<string> {
  const read = await runSh(checkScript, [
    folder,
    'handspike-agent',
    String(owner),
    mode,
    ...hashProgram(system),
  ]);
  expect(read.code).toBe(0);
  return read.stdout;
}

/** Installs the build into the folder as the test's account. */
async function install(
  folder: string,
  input: string = build,
  mode = '0755',
): Promise<{ code: number; stdout: string }> {
  return runSh(
    installScript,
    [
      folder,
      'handspike-agent',
      String(uid),
      String(gid),
      buildSha256,
      mode,
      ...hashProgram(system),
    ],
    input,
  );
}

/** A folder holding the copy, with mode 0755. */
function folderWithCopy(path: string): string {
  mkdirSync(path, { mode: 0o755, recursive: true });
  writeFileSync(join(path, 'handspike-agent'), build, { mode: 0o755 });
  return path;
}

/** Runs a program to its end, and answers whether it succeeded. */
function succeeds(command: string[]): boolean {
  return Bun.spawnSync(command, { stderr: 'ignore', stdout: 'ignore' }).exitCode === 0;
}

describe("a copy in an account's own state, at mode 0700", () => {
  test('installs the copy and each folder it makes as the owner’s alone, and the check then reads its SHA-256', async () => {
    const folder = join(scratch, 'home', '.local', 'state', 'handspike-executor');
    mkdirSync(join(scratch, 'home'), { mode: 0o755 });
    expect((await install(folder, build, '0700')).code).toBe(0);
    expect(statSync(join(folder, 'handspike-agent')).mode & 0o7777).toBe(0o700);
    expect(statSync(folder).mode & 0o7777).toBe(0o700);
    expect(statSync(join(scratch, 'home', '.local')).mode & 0o7777).toBe(0o700);
    expect(await check(folder, uid, '0700')).toBe(buildSha256);
  });

  test('reads a copy that another account may read or run as unrunnable, so the Hub installs it again', async () => {
    const folder = folderWithCopy(join(scratch, 'state', 'handspike-executor'));
    expect(await check(folder, uid, '0700')).toBe('unrunnable');
  });
});

describe('the check of the installed copy', () => {
  test('reads a copy that not every account can run as unrunnable, so the Hub installs it again', async () => {
    const folder = folderWithCopy(join(scratch, 'libexec', 'handspike'));
    chmodSync(join(folder, 'handspike-agent'), 0o700);
    expect(await check(folder)).toBe('unrunnable');
  });

  test('prints the SHA-256 of a copy whose folders are the owner’s alone', async () => {
    expect(await check(folderWithCopy(join(scratch, 'libexec', 'handspike')))).toBe(buildSha256);
  });

  test('prints missing when there is no copy', async () => {
    expect(await check(join(scratch, 'libexec', 'handspike'))).toBe('missing');
  });

  test('refuses a link at the folder inside a folder another account can write', async () => {
    const real = folderWithCopy(join(scratch, 'real'));
    const shared = join(scratch, 'shared');
    mkdirSync(shared);
    chmodSync(shared, 0o777);
    symlinkSync(real, join(shared, 'handspike'));
    expect(await check(join(shared, 'handspike'))).toBe('unsafe');
  });

  test('refuses a link at a folder above the folder, even where only the owner writes', async () => {
    folderWithCopy(join(scratch, 'real', 'handspike'));
    symlinkSync(join(scratch, 'real'), join(scratch, 'libexec'));
    expect(await check(join(scratch, 'libexec', 'handspike'))).toBe('unsafe');
  });

  test('refuses a folder its group can write', async () => {
    const folder = folderWithCopy(join(scratch, 'libexec', 'handspike'));
    chmodSync(join(scratch, 'libexec'), 0o775);
    expect(await check(folder)).toBe('unsafe');
  });

  // Run as root, the folder is root's, which the check takes from any owner.
  test.skipIf(uid === 0)('refuses a folder with another owner', async () => {
    const folder = folderWithCopy(join(scratch, 'libexec', 'handspike'));
    expect(await check(folder, uid + 4242)).toBe('unsafe');
  });

  test('refuses a path with a `..` part', async () => {
    folderWithCopy(join(scratch, 'libexec', 'handspike'));
    mkdirSync(join(scratch, 'other'));
    expect(await check(`${scratch}/other/../libexec/handspike`)).toBe('unsafe');
  });

  test.runIf(system === 'darwin')(
    'refuses a folder whose access control list lets another account write, with an extended attribute that hides the + from ls',
    async () => {
      const folder = folderWithCopy(join(scratch, 'libexec', 'handspike'));
      expect(succeeds(['xattr', '-w', 'com.example.handspike', 'mark', folder])).toBe(true);
      expect(succeeds(['chmod', '+a', 'everyone allow add_file', folder])).toBe(true);
      expect(await check(folder)).toBe('unsafe');
    },
  );

  test.runIf(system === 'linux' && succeeds(['sh', '-c', 'command -v setfacl']))(
    'refuses a folder whose access control list lets another account write',
    async () => {
      const folder = folderWithCopy(join(scratch, 'libexec', 'handspike'));
      expect(succeeds(['setfacl', '-m', 'u:nobody:rwx', folder])).toBe(true);
      expect(await check(folder)).toBe('unsafe');
    },
  );

  test.runIf(system === 'linux' && succeeds(['sh', '-c', 'command -v setfacl']))(
    'takes a folder whose access control list has a mask that grants no write',
    async () => {
      const folder = folderWithCopy(join(scratch, 'libexec', 'handspike'));
      expect(succeeds(['setfacl', '-m', 'u:nobody:rwx,m::rx', folder])).toBe(true);
      expect(await check(folder)).toBe(buildSha256);
    },
  );
});

describe('the install', () => {
  test('publishes nothing when what it reads is not the build, and leaves no staged copy', async () => {
    const folder = join(scratch, 'libexec', 'handspike');
    expect(await install(folder, '#!/bin/sh\necho other\n')).toEqual({
      code: 4,
      stdout: 'mismatch',
    });
    expect(readdirSync(folder)).toEqual([]);
  });

  test('makes each missing folder with mode 0755 and installs the copy', async () => {
    const folder = join(scratch, 'libexec', 'handspike');
    expect(await install(folder)).toEqual({ code: 0, stdout: '' });
    expect(statSync(join(scratch, 'libexec')).mode & 0o7777).toBe(0o755);
    expect(statSync(folder).mode & 0o7777).toBe(0o755);
    expect(statSync(join(folder, 'handspike-agent')).mode & 0o7777).toBe(0o755);
    expect(await check(folder)).toBe(buildSha256);
  });

  test('installs from many installs at once that each find the folders missing', async () => {
    for (let round = 0; round < 5; round++) {
      const folder = join(scratch, `round-${round}`, 'libexec', 'handspike');
      // oxlint-disable-next-line eslint/no-await-in-loop -- each round races its own installs.
      const installs = await Promise.all(Array.from({ length: 6 }, () => install(folder)));
      expect(installs).toEqual(installs.map(() => ({ code: 0, stdout: '' })));
      // oxlint-disable-next-line eslint/no-await-in-loop -- each round races its own installs.
      expect(await check(folder)).toBe(buildSha256);
    }
  });

  test('changes nothing through a link at the folder, and installs nothing', async () => {
    const victim = join(scratch, 'victim');
    mkdirSync(victim);
    chmodSync(victim, 0o700);
    symlinkSync(victim, join(scratch, 'handspike'));
    expect(await install(join(scratch, 'handspike'))).toEqual({ code: 3, stdout: 'unsafe' });
    expect(statSync(victim).mode & 0o7777).toBe(0o700);
    expect(existsSync(join(victim, 'handspike-agent'))).toBe(false);
  });

  test('makes no folder below a folder another account can write', async () => {
    const shared = join(scratch, 'shared');
    mkdirSync(shared);
    chmodSync(shared, 0o777);
    expect(await install(join(shared, 'libexec', 'handspike'))).toEqual({
      code: 3,
      stdout: 'unsafe',
    });
    expect(existsSync(join(shared, 'libexec'))).toBe(false);
  });
});
