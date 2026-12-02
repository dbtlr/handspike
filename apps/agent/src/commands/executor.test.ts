import {
  describeExecutorContract,
  localFixture,
} from '@handspike/engine/executor/contract-suite.js';
import type { Subject } from '@handspike/engine/executor/contract-suite.js';
import type { Channel } from '@handspike/engine/executor/remote/channel.js';
import { openRemoteExecutor } from '@handspike/engine/executor/remote/client.js';
import { linesOf } from '@handspike/engine/executor/remote/lines.js';

import Package from '../../package.json' with { type: 'json' };

const main = `${import.meta.dirname}/../main.ts`;

/**
 * The Agent's `executor` command, started from source as its own program with the home given and
 * a fixed PATH, and a channel over its standard input and output.
 */
function startExecutorCommand(home: string) {
  const child = Bun.spawn([process.execPath, main, 'executor'], {
    cwd: home,
    env: { HOME: home, PATH: '/usr/bin:/bin' },
    stderr: 'pipe',
    stdin: 'pipe',
    stdout: 'pipe',
  });
  const channel: Channel = {
    end: () => {
      void child.stdin.end();
    },
    lines: linesOf(child.stdout),
    send: (line) => {
      void child.stdin.write(`${line}\n`);
      void child.stdin.flush();
    },
  };
  return { channel, child };
}

/** The contract's subject: the client of a session with the Agent command, on a fixture here. */
async function agentCommandSubject(): Promise<Subject> {
  const fixture = localFixture();
  const { channel, child } = startExecutorCommand(fixture.home);
  const session = await openRemoteExecutor(channel, Package.version);
  return {
    ...fixture,
    close: async () => {
      await session.close();
      const code = await child.exited;
      if (code !== 0) {
        const stderr = await new Response(child.stderr).text();
        throw new Error(`The executor command exited ${code}: ${stderr}`);
      }
    },
    executor: session.executor,
  };
}

describeExecutorContract('the Agent executor command, run as a program', agentCommandSubject);
