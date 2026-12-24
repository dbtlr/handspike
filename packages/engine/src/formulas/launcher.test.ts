import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { OutcomeUnknownError } from '../executor/bounded.js';
import { programHost } from '../executor/contract-suite.js';
import type { Executor } from '../executor/executor.js';
import { localExecutor } from '../executor/local.js';
import { discoveryExecutor, withSudo } from '../executor/sudo.js';
import { recheck } from '../formula/drift.js';
import { inspectLocally } from '../inventory/probe.js';
import { builtInFormulas } from './index.js';
import { bash, scriptStep } from './scripts.js';

// The launcher in a real Bash. A scripted sudo starts it as the account of the test, so these tests
// cannot show a program that the account may not stop. The test rig shows that with the real sudo.

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function fixture(account: 'root' | 'user') {
  const home = makeScratchDirectory('launcher');
  const stop = new AbortController();
  const local = localExecutor(programHost(home), stop.signal);
  const executor: Executor = {
    ...local,
    run: async (program, args, options) =>
      program === '/usr/bin/sudo'
        ? local.run(args[5]!, args.slice(6), options)
        : local.run(program, args, options),
    sudoAuthorized: true,
  };
  const pids = () =>
    readdirSync(home)
      .filter((name) => name.endsWith('.pid'))
      .map((name) => Number(readFileSync(join(home, name), 'utf8')));
  onTestFinished(() => {
    for (const pid of pids().filter(alive)) {
      process.kill(pid, 'SIGKILL');
    }
  });
  const run = async (source: string, seconds = 1, through = executor, env = {}) =>
    bash(through, source, { FOLDER: home, ...env }, seconds, 'apply', account);
  return { executor, home, pids, run, stop };
}

// One program in the script's process group, and one in a session of its own, as `su -c` starts it.
const slow = `
cd "$FOLDER"
trap '' TERM
(trap '' TERM; exec /bin/bash -c 'echo $$ > group.pid; sleep 30') &
/usr/bin/perl -e 'use POSIX; fork and wait and exit; setsid(); open F, ">", "session.pid"; print F $$; close F; sleep 30'
touch finished
`;

for (const account of ['user', 'root'] as const) {
  test(`a ${account} script past its limit is stopped with the programs it started`, async () => {
    const { home, pids, run } = fixture(account);
    const error = await run(slow, 2).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({
      message: 'apply timed out at its limit of 2 s, and was stopped',
    });
    expect(error).not.toBeInstanceOf(OutcomeUnknownError);
    expect(pids()).toHaveLength(2);
    expect(pids().filter(alive)).toEqual([]);
    expect(existsSync(join(home, 'finished'))).toBe(false);
  }, 20_000);

  test(`a ${account} script within its limit gives its exit and sees its inputs as declared`, async () => {
    const { run } = fixture(account);
    // Inputs with the names that the launcher gives its own variables.
    const names = ['body', 'timer', 'code', 'rows', 'found', 'live', 'listed', 'more', 'i'];
    const env = Object.fromEntries(names.map((name) => [name, `the ${name}`]));
    const same = names.map((name) => `test "$${name}" = 'the ${name}' || exit 9`).join('\n');
    expect(await run(`${same}\nexit 2`, 20, undefined, env)).toBe(2);
    expect(await run('exit 0', 20)).toBe(0);
  }, 20_000);

  test(`a ${account} script that may still run has an unknown outcome`, async () => {
    const { executor, run } = fixture(account);
    const unstopped = async (base: Executor) =>
      run('exit 0', 1, {
        ...base,
        run: async (program, args, options) =>
          args.includes('-n')
            ? base.run(program, args, options)
            : { code: 194, stderr: '', stdout: '' },
      });
    await expect(unstopped(executor)).rejects.toThrow(OutcomeUnknownError);
    await expect(unstopped(executor)).rejects.toThrow(/limit of 1 s.*may still run/u);
  });

  test(`a ${account} script whose launcher ends only once the outer limit stops it has an unknown outcome`, async () => {
    const { executor, run } = fixture(account);
    // Here the outer limit passes before the launcher's own, as it can behind a slow sudo.
    const cut: Executor = {
      ...executor,
      run: async (program, args, options) =>
        executor.run(program, args, {
          ...options,
          ...(!args.includes('-n') && { timeoutMs: 500 }),
        }),
    };
    // The supervisor of a one-run password starts sudo itself, so it gets no root script here.
    const authorized = account === 'user' ? [withSudo(cut, 'fake-value')] : [];
    for (const through of [cut, discoveryExecutor(cut), ...authorized]) {
      await expect(run('sleep 30', 20, through)).rejects.toThrow(OutcomeUnknownError);
    }
  }, 20_000);
}

test('a user script’s own exit of 128 or more reads as 125, never as a time limit or a signal', async () => {
  const { run } = fixture('user');
  expect(await run('exit 127', 20)).toBe(127);
  for (const own of ['exit 128', 'exit 137', 'exit 193', 'exit 194', 'exit 255', 'kill -9 $$']) {
    expect(await run(own, 20), own).toBe(125);
  }
}, 20_000);

test('a user script whose launcher was killed has an unknown outcome', async () => {
  const { executor, run } = fixture('user');
  const killed = 'kill -9 $PPID; sleep 1';
  await expect(run(killed, 20)).rejects.toThrow(OutcomeUnknownError);
  await expect(run(killed, 20)).rejects.toThrow('apply was cut off, and may still run');
  const authorized = withSudo(executor, 'fake-value');
  await expect(run(killed, 20, authorized)).rejects.toThrow(OutcomeUnknownError);
  // Also when the script had asked for a password.
  const asked = run(`"$SUDO_ASKPASS"; ${killed}`, 20, discoveryExecutor(executor));
  await expect(asked).rejects.toThrow(OutcomeUnknownError);
}, 20_000);

test('a script that asked for a password and may still run has an unknown outcome', async () => {
  const { executor, run } = fixture('user');
  const through = discoveryExecutor({
    ...executor,
    run: async (program, args, options) => {
      const result = await executor.run(program, args, options);
      return result && !args.includes('-n') ? { ...result, code: 194 } : result;
    },
  });
  await expect(run('"$SUDO_ASKPASS"; exit 0', 20, through)).rejects.toThrow(OutcomeUnknownError);
});

test('a root script whose sudo was ended by a signal has an unknown outcome', async () => {
  const { executor, run } = fixture('root');
  const ended = (code: number): Executor => ({
    ...executor,
    run: async (program, args, options) =>
      args.includes('-n') ? executor.run(program, args, options) : { code, stderr: '', stdout: '' },
  });
  await expect(run('exit 0', 20, ended(137))).rejects.toThrow(OutcomeUnknownError);
  // sudo's own refusal, before it starts anything.
  await expect(run('exit 0', 20, ended(1))).rejects.not.toThrow(OutcomeUnknownError);
});

test('a drift pass stops a root check at its limit and reports it unchecked', async () => {
  const { executor, home, pids } = fixture('root');
  const recorded = {
    account: 'root',
    check: slow.replaceAll('$FOLDER', home),
    checkTimeoutSeconds: 2,
    digest: 'd'.repeat(64),
    inputs: {},
    name: 'slow',
    outputs: [],
  };
  const { name: formula, version: formulaVersion } = scriptStep;
  const kept = [{ formula, formulaVersion, recorded, thing: 'scripts.step:slow' }];
  const [checked] = await recheck(builtInFormulas, executor, kept, { detailLength: 128 });
  expect(checked).toMatchObject({
    detail: 'check timed out at its limit of 2 s, and was stopped',
    outcome: 'unchecked',
  });
  expect(pids()).toHaveLength(2);
  expect(pids().filter(alive)).toEqual([]);
}, 20_000);

test('a cancelled script is stopped with the programs it started', async () => {
  const { home, pids, run, stop } = fixture('user');
  const running = expect(run(slow, 30)).rejects.toThrow();
  await expect.poll(() => existsSync(join(home, 'session.pid')), { timeout: 5000 }).toBe(true);
  stop.abort();
  await running;
  await expect.poll(() => pids().filter(alive), { timeout: 5000 }).toEqual([]);
}, 20_000);

test('a one-run authorization that ends during a script leaves its outcome unknown', async () => {
  const { executor, home, run } = fixture('user');
  const authorization = new AbortController();
  const through = withSudo(executor, 'fake-value', authorization.signal);
  const running = expect(run('touch "$FOLDER/started"; sleep 30', 40, through)).rejects.toThrow(
    OutcomeUnknownError,
  );
  await expect.poll(() => existsSync(join(home, 'started')), { timeout: 5000 }).toBe(true);
  authorization.abort();
  await running;
}, 20_000);

/** A home, by default a plain one, and an Agent whose PATH holds only the system's folders and `bin`. */
function searchPath(name = 'home') {
  const scratch = makeScratchDirectory('launcher-path');
  const home = join(scratch, name);
  const bin = join(scratch, 'bin');
  const own = join(home, '.local', 'bin');
  const place = (folder: string, program: string, code: number) => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, program), `#!/bin/sh\nexit ${code}\n`, { mode: 0o755 });
  };
  mkdirSync(home, { recursive: true });
  const agent = (path = `${bin}:/usr/bin:/bin`) =>
    localExecutor(programHost(home, path), new AbortController().signal);
  const run = async (source: string, executor = agent()) =>
    bash(executor, source, {}, 20, 'apply', 'user');
  return { agent, bin, home, own, place, run };
}

test('a user script finds a program that a fact reports from ~/.local/bin', async () => {
  const { agent, own, place, run } = searchPath();
  place(own, 'own-tool', 7);
  const { facts } = await inspectLocally(agent(), ['program:own-tool']);
  expect(facts['program:own-tool']).toEqual({ status: 'yes' });
  expect(await run('own-tool')).toBe(7);
  // Also through a program that the script starts.
  expect(await run('/bin/sh -c own-tool')).toBe(7);
});

test('a user script takes the copy on the Agent PATH over the one in ~/.local/bin', async () => {
  const { bin, own, place, run } = searchPath();
  place(bin, 'both', 7);
  place(own, 'both', 8);
  expect(await run('both')).toBe(7);
});

test('a user script keeps an Agent PATH that already names ~/.local/bin', async () => {
  const { agent, bin, home, own, place, run } = searchPath();
  place(bin, 'both', 7);
  place(own, 'both', 8);
  const path = `${home}/.local/bin:${bin}:/usr/bin:/bin`;
  expect(await run(`test "$PATH" = '${path}' || exit 9; both`, agent(path))).toBe(8);
});

test('a user script gets no entry for a home that holds a colon', async () => {
  const { bin, run } = searchPath('a:b');
  expect(await run(`test "$PATH" = '${bin}:/usr/bin:/bin'`)).toBe(0);
});

test('a root script gets no ~/.local/bin from the launcher', async () => {
  // The scripted sudo passes the caller's PATH on, as sudo does without secure_path.
  const { run } = fixture('root');
  expect(await run(`test "$PATH" = '/usr/bin:/bin'`, 20)).toBe(0);
});
