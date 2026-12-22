import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { processHandle } from '@loomcli/core';
import { expect, test } from 'vite-plus/test';

import { scriptedExecutor } from '../executor/scripted.js';
import { inspectLocally, inspectionArgs, parseInspection } from './probe.js';

const collectedAt = '2026-12-13T12:00:00.000Z';
const disk =
  'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/root 1024 64 960 7% /Mount Point';
const output = (...records: string[]) =>
  [
    'inventory',
    'Linux',
    '6.1',
    'x86_64',
    'Test CPU',
    '2',
    '8192',
    'user',
    'user staff',
    disk,
    'git',
    'yes',
    'xcode-tools',
    'no',
    'homebrew',
    'no',
    ...records,
    'end',
    '',
  ].join('\0');

test('the Agent collects a dated inventory through the same bounded program used over SSH', async () => {
  const executor = scriptedExecutor(makeScratchDirectory('inspect'), {
    '/bin/sh': (args, options) => {
      expect(args).toEqual(inspectionArgs(['git']));
      expect(options?.timeoutMs).toBeGreaterThan(0);
      return { code: 0, stdout: output(), stderr: 'private diagnostic' };
    },
  });
  const inventory = await inspectLocally(executor, ['git']);
  expect(inventory).toEqual({
    collectedAt: expect.any(String),
    platform: 'Linux',
    release: '6.1',
    architecture: 'x86_64',
    cpu: 'Test CPU',
    cores: 2,
    memoryBytes: 8192,
    account: 'user',
    groups: ['user', 'staff'],
    disks: [{ mount: '/Mount Point', totalKiB: 1024, availableKiB: 960 }],
    locations: [],
    software: [],
    issues: [],
    facts: { git: { status: 'yes' }, 'xcode-tools': { status: 'no' }, homebrew: { status: 'no' } },
  });
});

// Redirect every absolute probe path to the fixture. The shell, find and the other
// system utilities stay real. Hardware and account queries answer from the fixture.
function machine(platform = 'Linux') {
  const root = makeScratchDirectory('inspect');
  const home = join(root, 'home/user');
  mkdirSync(home, { recursive: true });
  function file(path: string, content = 'echo private > "$HOME/ran"', mode = 0o755) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, { mode });
  }
  file(join(root, 'proc/cpuinfo'), 'model name : Test CPU');
  file(join(root, 'proc/meminfo'), 'MemTotal: 8 kB');
  async function inspect(checks: string[], path = join(home, 'bin')) {
    const [flag, script, ...args] = inspectionArgs(checks);
    if (!flag || !script) {
      throw new Error('Missing inspection program');
    }
    const stubs = `
      uname() { case $1 in -s) echo ${platform};; -r) echo 6.1;; -m) echo arm64;; esac; }
      df() { printf '%s\\n' '${disk}'; }
      id() { case $1 in -un) echo user;; -Gn) echo user staff;; esac; }
      getconf() { echo 2; }
      sw_vers() { echo 15.0; }
      sysctl() { case $2 in machdep.cpu.brand_string) echo 'Test CPU';; hw.ncpu) echo 4;; hw.memsize) echo 32768;; esac; }
    `;
    const child = processHandle().spawn(
      '/bin/sh',
      [flag, stubs + script.replaceAll('"/', '"$ROOT/'), ...args],
      {
        cwd: home,
        env: { HOME: home, PATH: path, ROOT: root },
      },
    );
    const exit = await child.exited;
    if (exit.kind !== 'exited' || exit.code !== 0) {
      throw new Error('Could not run fixture');
    }
    expect(existsSync(join(home, 'ran'))).toBe(false);
    return parseInspection(exit.stdout.text, checks, collectedAt);
  }
  return { file, root, home, inspect };
}

test('inspection keeps unfamiliar and duplicate executables, preserves names and never runs them', async () => {
  const { root, home, file, inspect } = machine();
  const first = join(home, 'a *');
  const second = join(home, 'b');
  for (const name of ['odd', 'find', '.hidden', "a\nend\n'$(echo ran > ran)", 'git', 'brew']) {
    file(join(first, name));
  }
  file(join(first, 'data'), 'private', 0o600);
  file(join(second, 'odd'));
  file(join(home, '.local/bin/other'));
  file(join(root, 'usr/local/bin/outside'));
  const result = await inspect(
    ['program:odd', 'program:outside', 'program:data'],
    [first, second, first].join(':'),
  );
  expect(result.software.map((entry) => entry.path).toSorted()).toEqual(
    [
      ...['odd', 'find', '.hidden', "a\nend\n'$(echo ran > ran)", 'git', 'brew'].map((name) =>
        join(first, name),
      ),
      join(second, 'odd'),
      join(home, '.local/bin/other'),
      join(root, 'usr/local/bin/outside'),
    ].toSorted(),
  );
  expect(result.facts).toMatchObject({
    'program:odd': { status: 'yes' },
    'program:outside': { status: 'no' },
    'program:data': { status: 'no' },
    git: { status: 'unknown' },
    homebrew: { status: 'unknown' },
  });
  expect(JSON.stringify(result)).not.toContain('private');
  expect(result.cpu).toBe('Test CPU');
  expect(result.memoryBytes).toBe(8192);
});

test('checks treat paths as data and keep failed lookups separate from absence', async () => {
  const { home, file, inspect } = machine();
  const path = join(home, 'bin');
  file(join(path, 'tool'));
  const loop = join(home, 'loop');
  symlinkSync(loop, loop);
  const strange = "a ' $(echo ran > ran)";
  mkdirSync(join(home, strange));
  const check = `writable:~/${strange}`;
  expect(inspectionArgs([check])[1]).toBe(inspectionArgs([])[1]);
  const result = await inspect(
    [
      'writable:~',
      'writable:~/missing',
      check,
      `writable:${loop}`,
      'program:tool',
      'program:other',
    ],
    `${path}:${loop}`,
  );
  expect(result.locations).toContainEqual({ path: loop, status: 'unknown' });
  expect(result.issues.some((issue) => issue.includes(loop))).toBe(true);
  expect(result.facts).toMatchObject({
    [check]: { status: 'yes' },
    'writable:~': { status: 'yes' },
    'writable:~/missing': { status: 'no' },
    [`writable:${loop}`]: { status: 'unknown' },
    'program:tool': { status: 'yes' },
    'program:other': { status: 'unknown' },
  });
});

test('Homebrew, Git and Xcode evidence distinguishes a fresh Mac, failed checks and a prepared Mac', async () => {
  const { root, home, file, inspect } = machine('Darwin');
  const select = join(root, 'usr/bin/xcode-select');
  const git = join(root, 'usr/bin/git');
  const brew = join(root, 'opt/homebrew');
  file(
    select,
    '#!/bin/sh\necho "xcode-select: error: unable to get active developer directory" >&2\nexit 1',
  );
  const fresh = await inspect([]);
  expect(fresh.facts).toMatchObject({
    git: { status: 'no' },
    'xcode-tools': { status: 'no' },
    homebrew: { status: 'no' },
    'writable:/opt/homebrew': { status: 'no' },
  });
  file(select, '#!/bin/sh\necho private >&2\nexit 1');
  file(join(brew, 'bin/brew'));
  const incomplete = await inspect([]);
  expect(JSON.stringify(incomplete)).not.toContain('private');
  expect(incomplete.facts).toMatchObject({
    git: { status: 'unknown' },
    'xcode-tools': { status: 'unknown' },
    homebrew: { status: 'unknown' },
  });
  file(select, `#!/bin/sh\necho "\${0%/usr/bin/*}/Library/Developer/CommandLineTools"`);
  file(git, '#!/bin/sh\necho "git version 2"');
  file(join(root, 'Library/Developer/CommandLineTools/usr/bin/clang'));
  file(join(brew, 'Library/Homebrew/brew.sh'));
  file(join(brew, 'Library/Homebrew/brew.rb'));
  for (const dir of [root, home]) {
    mkdirSync(join(dir, 'Applications/Tool.app'), { recursive: true });
  }
  const ready = await inspect([]);
  expect(ready).toMatchObject({
    release: '15.0',
    cpu: 'Test CPU',
    cores: 4,
    memoryBytes: 32768,
    facts: {
      git: { status: 'yes' },
      'xcode-tools': { status: 'yes' },
      homebrew: { status: 'yes' },
      'writable:/opt/homebrew': { status: 'yes' },
    },
  });
  for (const dir of [root, home]) {
    expect(ready.software).toContainEqual({
      path: join(dir, 'Applications/Tool.app'),
      kind: 'application',
    });
  }
  expect(ready.software).toContainEqual({ path: join(brew, 'bin/brew'), kind: 'executable' });
});

test('the Apple Git shim is listed but cannot establish a working Git on a fresh Mac', () => {
  const inventory = parseInspection(
    output('writable:/opt/homebrew', 'no', 'path', '/usr/bin/git', 'read', '/usr/bin')
      .replace('Linux', 'Darwin')
      .replace('git\0yes', 'git\0no'),
    ['program:git'],
    collectedAt,
  );
  expect(inventory.facts).toMatchObject({
    'program:git': { status: 'yes' },
    git: { status: 'no' },
  });
});

test('an unverified brew in a common location off PATH is inconclusive', () => {
  const inventory = parseInspection(
    output('executable', '/usr/local/bin/brew'),
    ['program:brew'],
    collectedAt,
  );
  expect(inventory.facts).toMatchObject({
    'program:brew': { status: 'no' },
    homebrew: { status: 'unknown' },
  });
});

test('Linux reports the distribution and ARM implementer and part when the CPU has no model name', async () => {
  const { root, home, file, inspect } = machine();
  file(join(root, 'proc/cpuinfo'), 'CPU implementer\t: 0x61\nCPU part\t: 0x000');
  file(join(root, 'etc/os-release'), 'PRETTY_NAME="Example Linux 13"\necho private > "$HOME/ran"');
  const bin = join(home, 'bin');
  mkdirSync(bin);
  symlinkSync('missing', join(bin, 'tool'));
  const result = await inspect(['program:tool']);
  expect(result.release).toBe('Example Linux 13');
  expect(result.cpu).toBe('Implementer 0x61, part 0x000');
  expect(result.issues.filter((issue) => issue.includes('/tool'))).toHaveLength(1);
  expect(result.facts['program:tool']?.status).toBe('unknown');
});

test('partial reads report gaps and incomplete or oversized output cannot establish absence', () => {
  const partial = parseInspection(output().replace(disk, '').replace('8192', ''), [], collectedAt);
  expect(partial.memoryBytes).toBeNull();
  expect(partial.disks).toEqual([]);
  expect(partial.issues).toHaveLength(2);
  expect(() => parseInspection(output().slice(0, -4), ['program:tool'], collectedAt)).toThrow(
    'incomplete',
  );
  expect(() =>
    parseInspection(output('path', '/bin/tool') + 'x'.repeat(16 * 1024 * 1024), [], collectedAt),
  ).toThrow('limit');
});

test('a broken link outside PATH cannot hold a recipe asking about PATH', async () => {
  const { home, inspect } = machine();
  const bin = join(home, '.local/bin');
  mkdirSync(bin, { recursive: true });
  symlinkSync('missing', join(bin, 'tool'));
  const result = await inspect(['program:tool']);
  expect(result.facts['program:tool']?.status).toBe('no');
  expect(result.issues.some((issue) => issue.includes('/tool'))).toBe(true);
});

test('an inspection answers for full passwordless sudo only when asked', async () => {
  const executor = scriptedExecutor(makeScratchDirectory('asked-sudo'), {
    '/bin/sh': () => ({ code: 0, stderr: '', stdout: output() }),
    '/usr/bin/sudo': () => ({
      code: 0,
      stderr: '',
      stdout: `User user may run the following commands on node-a:

Sudoers entry:
    RunAsUsers: ALL
    Options: !authenticate
    Commands:
\tALL
`,
    }),
  });
  expect(await inspectLocally(executor, [])).not.toHaveProperty('fullPasswordlessSudo');
  expect(executor.calls).toHaveLength(1);
  expect(await inspectLocally(executor, [], [], true)).toMatchObject({
    fullPasswordlessSudo: 'allowed',
  });
});

test('legacy sudo must confirm the exact command and a matching passwordless entry', async () => {
  const calls = [
    { command: '/usr/bin/example', args: ['reload', 'a'] },
    { command: '/usr/bin/example', args: ['reload a'] },
    { command: '/usr/bin/example', args: ['reload', 'b'] },
    { command: '/usr/bin/example', args: ['reload', 'c'] },
    { command: '/usr/bin/example', args: ['reload', 'd'] },
  ];
  const list = `User user may run the following commands on node-a:

Sudoers entry:
    RunAsUsers: root
    Options: !authenticate
    Commands:
\t/usr/bin/example reload a
\t/usr/bin/example reload c

Sudoers entry:
    RunAsUsers: root
    Options: authenticate
    Commands:
\t/usr/bin/example reload c
`;
  const executor = scriptedExecutor(makeScratchDirectory('sudo-inventory'), {
    '/bin/sh': () => ({ code: 0, stdout: output(), stderr: '' }),
    '/usr/bin/sudo': (args) => {
      if (args.includes('-V')) {
        return { code: 0, stdout: 'Sudo version 1.9.13p3\n', stderr: '' };
      }
      if (!args.includes('--')) {
        return { code: 0, stdout: list, stderr: '' };
      }
      return args.at(-1) === 'b'
        ? { code: 1, stdout: '', stderr: '' }
        : { code: 0, stdout: `${args.slice(6).join(' ')}\n`, stderr: '' };
    },
  });
  const inventory = await inspectLocally(executor, [], calls);
  expect(Object.values(inventory.passwordlessSudo ?? {})).toEqual([
    'allowed',
    'allowed',
    'denied',
    'password-required',
    'unknown',
  ]);
  expect(JSON.stringify(inventory)).not.toContain('reload');
  expect(
    executor.calls
      .slice(1)
      .filter((call) => !call.includes('-V'))
      .every(
        (call) =>
          call[0] === '/usr/bin/sudo' &&
          call.includes('-ll') &&
          call.includes('-n') &&
          call.includes('-k'),
      ),
  ).toBe(true);
});

test('sudo 1.9.13p2 uses the literal rule list because its command lookup includes the program in the arguments', async () => {
  const executor = scriptedExecutor(makeScratchDirectory('old-sudo'), {
    '/bin/sh': () => ({ code: 0, stdout: output(), stderr: '' }),
    '/usr/bin/sudo': (args) => {
      if (args.includes('-V')) {
        return { code: 0, stdout: 'Sudo version 1.9.13p2\n', stderr: '' };
      }
      if (args.includes('--')) {
        return { code: 1, stdout: '', stderr: '' };
      }
      return {
        code: 0,
        stdout: `User user may run the following commands on node-a:

Sudoers entry:
    RunAsUsers: root
    Options: !authenticate
    Commands:
\t/usr/bin/example reload a
\t/usr/bin/other ""
`,
        stderr: '',
      };
    },
  });
  const inventory = await inspectLocally(
    executor,
    [],
    [
      { command: '/usr/bin/example', args: ['reload', 'a'] },
      { command: '/usr/bin/example', args: ['reload', 'b'] },
      { command: '/usr/bin/other', args: [] },
    ],
  );
  expect(Object.values(inventory.passwordlessSudo ?? {})).toEqual(['allowed', 'denied', 'allowed']);
});
