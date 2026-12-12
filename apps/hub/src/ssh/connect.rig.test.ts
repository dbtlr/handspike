import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { describeExecutorContract } from '@handspike/engine/executor/contract-suite.js';
import type { Subject } from '@handspike/engine/executor/contract-suite.js';
import type { Executor } from '@handspike/engine/executor/executor.js';
import { makeScratchDirectory, scratchRoot } from '@handspike/testing/scratch.js';
import { afterAll, describe, vi } from 'vite-plus/test';

import Package from '../../package.json' with { type: 'json' };
import { sshConnection } from './connect.js';
import type { SshAccount } from './connection.js';
import { farFixture, farFixtureCommand } from './far-fixture.js';
import { systemLayout } from './programs.js';
import { loginOf, machineOf, rigBuilds, rigHost, rigKinds, rigMachine, rigTarget } from './rig.js';
import type { RigMachine } from './rig.js';
import { openSshTransport } from './transport.js';

// The executor contract (contract-suite.ts) against the Hub's SSH executor on each machine of the
// test rig (rig.ts), as the login account and as root. Each test opens a connection of its own,
// since closing the connection is how a run is cancelled. The fixture seeds and inspects files
// through a session of its own on that connection, as the same account, in a new folder in the
// account's home (far-fixture.ts). The executor under test is the Agent's `executor` command,
// built at the Hub's version for the machine's target. When the file ends, it removes the
// installed copy. Run the rig test files one at a time (`--no-file-parallelism`).

// Each test logs in, checks the installed copy, and starts two sessions; the suite's longer tests
// make hundreds of calls each way.
vi.setConfig({ hookTimeout: 120_000, testTimeout: 600_000 });

const builds = rigBuilds();

/** A subject on a fresh connection: the executor and the fixture act as `as`. */
async function sshSubject(rig: RigMachine, as: SshAccount): Promise<Subject> {
  const scratch = makeScratchDirectory('ssh-contract');
  const target = rigTarget(rig);
  const build = await builds.build(target);
  const transport = await openSshTransport(rigHost(scratch), machineOf(rig), loginOf(rig), {
    build: (asked) => (asked === target ? build : undefined),
    folder: join(scratch, 'connection'),
    knownHostsFile: join(scratch, 'known_hosts'),
    version: Package.version,
  });
  const connection = sshConnection(transport, Package.version);
  try {
    const {
      remove,
      root: _root,
      ...fixture
    } = await farFixture(await transport.startSession(as, { command: () => farFixtureCommand }));
    let executor: Executor;
    try {
      executor = await connection.executor(as);
    } catch (error) {
      await remove().catch(() => undefined);
      throw error;
    }
    let closing: Promise<void> | undefined;
    const close = async (): Promise<void> => {
      try {
        await remove();
      } finally {
        await connection.close();
      }
    };
    return {
      ...fixture,
      close: async () => {
        closing ??= close();
        return closing;
      },
      executor,
    };
  } catch (error) {
    await connection.close();
    throw error;
  }
}

/** Removes the installed copy, and the folder above it when it is empty, in one session. */
async function removeInstalled(rig: RigMachine): Promise<void> {
  // This runs after every test, where `makeScratchDirectory` cannot register its removal, so it
  // makes and removes its own folder under the same root.
  mkdirSync(scratchRoot, { recursive: true });
  const scratch = mkdtempSync(join(scratchRoot, 'ssh-contract-cleanup-'));
  try {
    await removeInstalledWith(rig, scratch);
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
}

async function removeInstalledWith(rig: RigMachine, scratch: string): Promise<void> {
  const target = rigTarget(rig);
  const build = await builds.build(target);
  const transport = await openSshTransport(rigHost(scratch), machineOf(rig), loginOf(rig), {
    build: (asked) => (asked === target ? build : undefined),
    folder: join(scratch, 'connection'),
    knownHostsFile: join(scratch, 'known_hosts'),
    version: Package.version,
  });
  try {
    const channel = await transport.startSession('root', {
      command: () => [
        'sh',
        '-c',
        'rm -r -- "$1"; rmdir "$2" 2>/dev/null; ls -d "$1" 2>/dev/null; true',
        'sh',
        systemLayout.folder('linux', ''),
        '/usr/local/libexec',
      ],
    });
    channel.end();
    const left: string[] = [];
    for await (const line of channel.lines) {
      left.push(line);
    }
    if (left.length > 0) {
      throw new Error(`The installed copy is still on ${rig.name}: ${left.join(' ')}`);
    }
  } finally {
    await transport.close();
  }
}

const running = rigKinds.flatMap((kind) => {
  const rig = rigMachine(kind);
  return rig === undefined ? [] : [rig];
});

afterAll(async () => {
  try {
    await Promise.all(running.map(removeInstalled));
  } finally {
    builds.remove();
  }
});

for (const kind of rigKinds) {
  const rig = rigMachine(kind);
  describe.skipIf(rig === undefined)(`the SSH executor on the rig's ${kind} machine`, () => {
    for (const as of ['login', 'root'] as const) {
      describeExecutorContract(`as the ${as} account`, async () => {
        if (rig === undefined) {
          throw new Error(`The rig runs no ${kind} machine.`);
        }
        return sshSubject(rig, as);
      });
    }
  });
}
