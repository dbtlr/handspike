import { writeFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { programHost } from './contract-suite.js';
import { createLocalExecutor, localExecutor } from './local.js';
import { discoveryExecutor, authorizeSudo, requireSudo, withSudo } from './sudo.js';

test('the broker refuses a direct helper call, preserves program input and leaves no helper', async () => {
  const home = makeScratchDirectory('askpass');
  const base = localExecutor(programHost(home), new AbortController().signal);
  const executor = withSudo(base, 'fake-value');
  const result = await executor.run(
    '/bin/bash',
    ['-c', 'cat; "$SUDO_ASKPASS" && exit 9; echo done'],
    { cwd: home, input: 'original\n', timeoutMs: 3000 },
  );
  expect(result).toEqual({ code: 0, stdout: 'original\ndone\n', stderr: '' });
  expect(readdirSync(home)).toEqual([]);
});

test('a failing supervisor cannot echo the password into results or errors', async () => {
  const home = makeScratchDirectory('sudo-output');
  const base = createLocalExecutor(home, async (_program, args, options) => {
    const echoed = options?.input ?? '';
    if (args.includes('broken')) {
      throw new Error(echoed);
    }
    return { code: 1, stderr: echoed, stdout: echoed };
  });
  const executor = withSudo(base, 'fake-value');
  expect(JSON.stringify(await executor.run('failed', []))).not.toContain('fake-value');
  await expect(executor.run('broken', [])).rejects.toThrow('could not run the authorized program');
});

test.each([
  [0, true, 'accepted'],
  [1, true, 'sudo-password-refused'],
  [1, false, 'sudo-validation-failed'],
] as const)('validation exit %i with helper %s gives %s', async (code, answered, expected) => {
  const home = makeScratchDirectory('sudo-check');
  const calls: string[][] = [];
  const base = createLocalExecutor(home, async (program, args, options) => {
    if (args.includes('-ll')) {
      return { code: 1, stderr: 'sudo: a password is required\n', stdout: '' };
    }
    calls.push([program, ...args]);
    if (answered) {
      writeFileSync(join(dirname(options!.env!.SUDO_ASKPASS!), 'answered'), '');
    }
    return { code, stdout: '', stderr: '' };
  });
  const stop = new AbortController();
  const result = await authorizeSudo(base, 'fake-value', stop.signal);
  expect('reason' in result ? result.reason : 'accepted').toBe(expected);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.slice(-6)).toEqual(['/usr/bin/sudo', '-k', '-A', '-u', 'root', '-v']);
  expect(JSON.stringify(calls)).not.toContain('fake-value');
  stop.abort();
  if ('executor' in result) {
    await expect(result.executor.run('anything', [])).rejects.toThrow(/ended/u);
  }
  expect(readdirSync(home)).toEqual([]);
});

test('a password that full passwordless sudo makes unnecessary is never handed to a program', async () => {
  const calls: string[][] = [];
  const base = createLocalExecutor(
    makeScratchDirectory('sudo-unneeded'),
    async (program, args, options) => {
      calls.push([program, ...args, options?.input ?? '']);
      return {
        code: 0,
        stderr: '',
        stdout: args.includes('-ll')
          ? '\nSudoers entry:\n    RunAsUsers: ALL\n    Options: !authenticate\n    Commands:\n\tALL\n'
          : '',
      };
    },
  );
  const result = await authorizeSudo(base, 'fake-value', new AbortController().signal);
  if (!('executor' in result)) {
    throw new Error(result.reason);
  }
  await requireSudo(result.executor);
  await result.executor.run('anything', []);
  expect(calls.flat()).not.toContain('-v');
  expect(JSON.stringify(calls)).not.toContain('fake-value');
});

test('a password sudo never asked for leaves the run going, and work that needs one says why it failed', async () => {
  const calls: string[][] = [];
  const base = createLocalExecutor(
    makeScratchDirectory('sudo-unconfirmed'),
    async (program, args, options) => {
      calls.push([program, ...args]);
      expect(program === '/usr/bin/perl' || !options?.input).toBe(true);
      return { code: 0, stderr: '', stdout: '' };
    },
  );
  const result = await authorizeSudo(base, 'fake-value', new AbortController().signal);
  if (!('executor' in result)) {
    throw new Error(result.reason);
  }
  expect(await result.executor.run('ordinary', [])).toMatchObject({ code: 0 });
  expect(calls.at(-1)).toEqual(['ordinary']);
  await expect(requireSudo(result.executor)).rejects.toThrow(
    /needs sudo.*password.*could not be confirmed.*verifypw/u,
  );
});

test('a timeout preserves a helper request, while a timeout alone proves nothing', async () => {
  const home = makeScratchDirectory('discovery');
  const base = localExecutor(programHost(home), new AbortController().signal);
  const executor = discoveryExecutor(base);
  const run = (text: string) =>
    executor.run('/bin/bash', ['-c', text], { cwd: home, timeoutMs: 350, isolated: true });
  await expect(run('"$SUDO_ASKPASS"; exec sleep 4')).rejects.toThrow('needs sudo');
  await expect(run('exec sleep 4')).rejects.toThrow('timed out');
  expect(readdirSync(home)).toEqual([]);
});
