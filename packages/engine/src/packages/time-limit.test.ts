import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { OutcomeUnknownError } from '../executor/bounded.js';
import { programHost } from '../executor/contract-suite.js';
import type { Executor } from '../executor/executor.js';
import { localExecutor } from '../executor/local.js';
import { discoveryExecutor, withSudo } from '../executor/sudo.js';
import { aptAdapter } from './apt.js';
import { brewAdapter } from './brew.js';
import { miseAdapter } from './mise.js';
import { brewItem, miseItem } from './schema.js';

// A package manager that ends when its limit passes, and leaves a program it started running. The
// stand-in takes the place of every program, so no real manager or sudo ever runs here.

const brew = { launcher: '/opt/homebrew/bin/brew', otherOwner: false, writable: true };
const mise = { launcher: '/opt/homebrew/bin/mise', writable: true };
const hello = brewItem.parse({
  greedy: false,
  kind: 'formula',
  manager: 'brew',
  name: 'hello',
  state: 'present',
});
const node = miseItem.parse({ manager: 'mise', name: 'node', state: 'present', version: '22' });

const changes: [string, (executor: Executor) => Promise<unknown>][] = [
  ['brew', async (executor) => brewAdapter.install(executor, brew, hello)],
  ['mise', async (executor) => miseAdapter.use(executor, mise, node, false)],
  ['apt', async (executor) => aptAdapter.install(executor, 'hello')],
];
const reads: [string, (executor: Executor) => Promise<unknown>][] = [
  ['brew', async (executor) => brewAdapter.installed(executor, brew)],
  ['mise', async (executor) => miseAdapter.installed(executor, mise)],
  ['apt', async (executor) => aptAdapter.packages(executor)],
];

function fixture() {
  const home = makeScratchDirectory('package-limit');
  const manager = join(home, 'manager');
  const child = join(home, 'child.pid');
  writeFileSync(
    manager,
    `#!/bin/bash
/bin/sleep 20 >/dev/null 2>&1 &
echo $! > '${child}'
[ -z "$ASKS" ] || "$SUDO_ASKPASS"
wait
`,
    { mode: 0o755 },
  );
  const pid = () => (existsSync(child) ? Number(readFileSync(child, 'utf8')) : undefined);
  onTestFinished(() => {
    try {
      process.kill(pid()!, 'SIGKILL');
    } catch {
      // It never started, or has ended.
    }
  });
  const local = localExecutor(programHost(home), new AbortController().signal);
  const executor = (asks = false): Executor => ({
    ...local,
    run: async (program, args, options) => {
      const limited = {
        ...options,
        env: { ...options?.env, ...(asks && { ASKS: '1' }) },
        timeoutMs: 1500,
      };
      // The supervisor of a one-run password stays, and its program is the last it is given.
      return program === '/usr/bin/perl'
        ? local.run(program, [...args.slice(0, 6), manager], limited)
        : local.run(manager, [], limited);
    },
  });
  return { alive: () => process.kill(pid()!, 0), executor };
}

/** What `work` failed with. */
async function outcome(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error) {
    return error;
  }
  throw new Error('it succeeded');
}

test.each(changes)(
  'a change by %s that passes its limit has an unknown outcome',
  async (_, change) => {
    const { alive, executor } = fixture();
    expect(await outcome(change(executor()))).toBeInstanceOf(OutcomeUnknownError);
    expect(alive()).toBe(true);
  },
);

test.each(changes)(
  'a change by %s that passes its limit with a one-run password has an unknown outcome',
  async (_, change) => {
    const { alive, executor } = fixture();
    const through = withSudo(executor(), 'fake-value');
    expect(await outcome(change(through))).toBeInstanceOf(OutcomeUnknownError);
    expect(alive()).toBe(true);
  },
);

test.each(changes)(
  'a change by %s that asked for a password and passes its limit has an unknown outcome',
  async (_, change) => {
    const { executor } = fixture();
    const through = discoveryExecutor(executor(true));
    expect(await outcome(change(through))).toBeInstanceOf(OutcomeUnknownError);
  },
);

test.each(reads)('a read by %s that passes its limit is a plain failure', async (_, read) => {
  const { executor } = fixture();
  const error = await outcome(read(executor()));
  expect(error).toMatchObject({ message: 'program timed out' });
  expect(error).not.toBeInstanceOf(OutcomeUnknownError);
});
