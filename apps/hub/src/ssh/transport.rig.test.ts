import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import type { Channel } from '@handspike/engine/executor/remote/channel.js';
import { makeScratchDirectory, scratchRoot } from '@handspike/testing/scratch.js';
import { afterAll, describe, expect, test } from 'vite-plus/test';

import type { SshLogin, SshMachine } from './connection.js';
import { HostKeyRefusedError } from './errors.js';
import { hashProgram, systemLayout } from './programs.js';
import { loginOf, machineOf, rigBuilds, rigHost, rigKinds, rigMachine, rigTarget } from './rig.js';
import type { RigMachine } from './rig.js';
import { openSshTransport } from './transport.js';
import type { SshTransport } from './transport.js';

// The SSH transport against each machine of the test rig (rig.ts), which must already run. It
// builds the Agent for each machine's target once, installs it on the machine, and removes what it
// installed in a hook when its tests end. Run the rig test files one at a time (`--no-file-parallelism`): each
// installs the same copy on the same machines, and each removes it when it ends.

const builds = rigBuilds();
afterAll(() => {
  builds.remove();
});

/** The rig machines a test opened a connection to, where a session could have installed the copy. */
const opened = new Set<string>();

async function open(
  scratch: string,
  rig: RigMachine,
  machine: SshMachine,
  login: SshLogin,
): Promise<SshTransport> {
  const target = rigTarget(rig);
  const build = await builds.build(target);
  const transport = await openSshTransport(rigHost(scratch), machine, login, {
    build: (asked) => (asked === target ? build : undefined),
    folder: join(scratch, 'connection'),
    knownHostsFile: join(scratch, 'known_hosts'),
    version: '0.0.0',
  });
  opened.add(rig.name);
  return transport;
}

async function allLines(channel: Channel): Promise<string[]> {
  const lines: string[] = [];
  for await (const line of channel.lines) {
    lines.push(line);
  }
  return lines;
}

async function run(
  transport: SshTransport,
  as: Parameters<SshTransport['startSession']>[0],
  words: readonly string[],
): Promise<string[]> {
  const channel = await transport.startSession(as, { command: () => words });
  channel.end();
  return allLines(channel);
}

/** One line of `ls -ldn`: the mode string, the owner's user ID, and the group's ID. */
function listed(line: string): { mode: string; uid: string; gid: string } {
  const [mode = '', , uid = '', gid = ''] = line.trim().split(/\s+/u);
  return { gid, mode, uid };
}

/** Whether a mode string of `ls -l` lets the group or others write. */
const othersWrite = (mode: string): boolean => mode[5] === 'w' || mode[8] === 'w';

/**
 * A program that prints each folder from a path up to `/`, as `ls -ldn` does, the path's own line
 * first. `ls -ldn` prints the same columns on GNU and BSD systems.
 */
const chainLister = [
  'sh',
  '-c',
  'p=$1; while :; do ls -ldn -- "$p"; [ "$p" = / ] && break; p=$(dirname -- "$p"); done',
  'sh',
];

/** A program that prints a file's inode and modification time, the same on Linux and macOS. */
const stamper = [
  '/usr/bin/perl',
  '-e',
  String.raw`my @s = lstat $ARGV[0] or exit 1; print "$s[1] $s[9]\n"`,
];

const installedFolder = systemLayout.folder('linux', '');
const installed = `${installedFolder}/${systemLayout.name}`;

/**
 * Removes the installed copy, and the folder above it when it is empty, in one session that also
 * checks it is gone: a later session start would install it again. It runs after the tests, where
 * `makeScratchDirectory` cannot register a removal, so it makes and removes its own folder.
 */
async function removeInstalled(rig: RigMachine): Promise<void> {
  mkdirSync(scratchRoot, { recursive: true });
  const scratch = mkdtempSync(join(scratchRoot, 'ssh-rig-cleanup-'));
  try {
    const transport = await open(scratch, rig, machineOf(rig), loginOf(rig));
    try {
      const left = await run(transport, 'root', [
        'sh',
        '-c',
        'rm -r -- "$1"; rmdir "$2" 2>/dev/null; ls -d "$1" 2>/dev/null; true',
        'sh',
        installedFolder,
        '/usr/local/libexec',
      ]);
      if (left.length > 0) {
        throw new Error(`The installed copy is still on ${rig.name}: ${left.join(' ')}`);
      }
    } finally {
      await transport.close();
    }
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
}

for (const kind of rigKinds) {
  const rig = rigMachine(kind);
  const machine = (): RigMachine => {
    if (rig === undefined) {
      throw new Error(`The rig runs no ${kind} machine.`);
    }
    return rig;
  };
  describe.skipIf(rig === undefined)(`the SSH transport on the rig's ${kind} machine`, () => {
    test('a wrong declared key is refused before login, and pins nothing', async () => {
      const scratch = makeScratchDirectory('ssh-rig');
      const wrong =
        'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEhvc3RLZXlUaGF0VGhlTWFjaGluZURvZXNOb3RIb2xk';
      await expect(
        open(scratch, machine(), machineOf(machine(), [wrong]), loginOf(machine())),
      ).rejects.toBeInstanceOf(HostKeyRefusedError);
      expect(existsSync(join(scratch, 'known_hosts'))).toBe(false);
      expect(existsSync(join(scratch, 'connection'))).toBe(false);
    }, 60_000);

    test('the right keys pin, a password login works, and sudo acts as root and as the login account', async () => {
      const scratch = makeScratchDirectory('ssh-rig');
      const transport = await open(scratch, machine(), machineOf(machine()), loginOf(machine()));
      try {
        expect(transport.target).toBe(rigTarget(machine()));
        const pinned = readFileSync(join(scratch, 'known_hosts'), 'utf8');
        for (const key of machine().hostKeys) {
          expect(pinned).toContain(`${machine().address} ${key}\n`);
        }
        expect(await run(transport, 'root', ['id', '-un'])).toEqual(['root']);
        expect(await run(transport, 'login', ['id', '-un'])).toEqual([machine().user]);
      } finally {
        await transport.close();
      }
      expect(existsSync(join(scratch, 'connection'))).toBe(false);
    }, 600_000);

    test('the build is installed root-owned with mode 0755 in a chain only root writes, and not uploaded again', async () => {
      const scratch = makeScratchDirectory('ssh-rig');
      const transport = await open(scratch, machine(), machineOf(machine()), loginOf(machine()));
      try {
        const system = kind === 'linux' ? 'linux' : 'darwin';
        const sha = (
          await run(transport, 'login', [
            'sh',
            '-c',
            '"$@" < "$0"',
            installed,
            ...hashProgram(system),
          ])
        )[0]?.split(' ')[0];
        const local = new Bun.CryptoHasher('sha256')
          .update(await Bun.file(await builds.build(rigTarget(machine()))).bytes())
          .digest('hex');
        expect(sha).toBe(local);
        const chain = (await run(transport, 'login', [...chainLister, installed])).map(listed);
        expect(chain[0]).toMatchObject({ gid: '0', uid: '0' });
        expect(chain[0]?.mode.slice(0, 10)).toBe('-rwxr-xr-x');
        expect(chain.length).toBeGreaterThan(3);
        for (const entry of chain.slice(1)) {
          expect(entry.uid).toBe('0');
          expect(entry.mode[0]).toBe('d');
          expect(othersWrite(entry.mode)).toBe(false);
        }
        const stamp = [...stamper, installed];
        const before = await run(transport, 'login', stamp);
        expect(before).toHaveLength(1);
        await run(transport, 'root', ['true']);
        expect(await run(transport, 'login', stamp)).toEqual(before);
      } finally {
        await transport.close();
      }
    }, 600_000);

    test('sessions as root and as the login account stream both ways, and no process shows the password', async () => {
      const scratch = makeScratchDirectory('ssh-rig');
      const login = loginOf(machine());
      const transport = await open(scratch, machine(), machineOf(machine()), login);
      try {
        const echo = ['sh', '-c', 'while IFS= read -r line; do echo "$(id -un) $line"; done'];
        const asRoot = await transport.startSession('root', { command: () => echo });
        const asLogin = await transport.startSession('login', { command: () => echo });
        const rootLines = asRoot.lines[Symbol.asyncIterator]();
        const loginLines = asLogin.lines[Symbol.asyncIterator]();
        asRoot.send('one');
        expect((await rootLines.next()).value).toBe('root one');
        asLogin.send('two');
        expect((await loginLines.next()).value).toBe(`${machine().user} two`);

        // Both sessions still run: every process's arguments and environment, read as root.
        const processes = await run(transport, 'root', ['ps', 'axeww', '-o', 'args']);
        expect(processes.length).toBeGreaterThan(5);
        expect(processes.join('\n')).not.toContain(login.password);

        asRoot.send('three');
        expect((await rootLines.next()).value).toBe('root three');
        asRoot.end();
        asLogin.end();
        expect((await rootLines.next()).done).toBe(true);
        expect((await loginLines.next()).done).toBe(true);
      } finally {
        await transport.close();
      }
    }, 600_000);

    // In a hook, so a run that selects only some tests still leaves the machine as it found it.
    afterAll(async () => {
      // Only where a test opened a connection: a run of the refused-key test alone installs nothing.
      if (opened.has(machine().name)) {
        await removeInstalled(machine());
      }
    }, 600_000);
  });
}
