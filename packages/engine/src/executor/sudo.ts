import { unlinkSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';

import { checkFullPasswordlessSudo } from '../inventory/permissions.js';
import { askpass, superviseSudo } from './askpass.js';
import { OutcomeUnknownError, ProgramTimedOutError } from './bounded.js';
import type { Executor, RunResult } from './executor.js';
import { childPath } from './path.js';

/**
 * sudo's options for work that runs as root: no cached credential, the run's password helper, and
 * root by name, because a sudoers `runas_default` otherwise chooses the account.
 */
export const asRoot = ['-k', '-A', '-u', 'root'] as const;

const unconfirmed =
  'needs sudo, and the supplied password could not be confirmed because sudo never asked for it. Check the verifypw option in the sudo rules of the managed account';

export class NeedsSudoError extends Error {
  /** How the program that asked for the password ended, when it did. */
  readonly result: RunResult | undefined;

  constructor(
    executor?: Pick<Executor, 'sudoUnconfirmed'>,
    result?: RunResult,
    options?: ErrorOptions,
  ) {
    super(executor?.sudoUnconfirmed ? unconfirmed : 'needs sudo', options);
    this.name = 'NeedsSudoError';
    this.result = result;
  }
}

/**
 * Lets work that needs root go on only with one-run authorization or full passwordless sudo, which
 * it reads from sudo's rules each time, so a rule removed since the plan stops the work here.
 */
export async function requireSudo(executor: Executor): Promise<void> {
  if (!executor.sudoAuthorized && (await checkFullPasswordlessSudo(executor)) !== 'allowed') {
    throw new NeedsSudoError(executor);
  }
}

// A private helper per program lets a check report a request even if the program
// ignores sudo's failure. No server, password or sudo installation is needed.
export function discoveryExecutor(base: Executor): Executor {
  return {
    ...base,
    run: async (program, args, options) => {
      const directory = await base.temporaryDirectory();
      try {
        const helper = childPath(directory, 'ask');
        await writeFile(helper, '#!/bin/sh\n: > "$0.requested"\nexit 1\n', {
          mode: 0o700,
          flag: 'wx',
        });
        let result;
        try {
          result = await base.run(program, args, {
            ...options,
            env: { ...options?.env, SUDO_ASKPASS: helper },
          });
        } catch (error) {
          if (!(error instanceof OutcomeUnknownError) && (await base.stat(`${helper}.requested`))) {
            throw new NeedsSudoError(base, undefined, { cause: error });
          }
          throw error;
        }
        if (await base.stat(`${helper}.requested`)) {
          throw new NeedsSudoError(base, result);
        }
        return result;
      } finally {
        await base.remove(directory);
      }
    },
  };
}

async function supervised(
  base: Executor,
  password: string,
  validate: boolean,
  program: string,
  args: readonly string[],
  options?: Parameters<Executor['run']>[2],
  signal?: AbortSignal,
) {
  const directory = await base.temporaryDirectory();
  const revoke = () => {
    try {
      unlinkSync(childPath(directory, 'ask'));
    } catch {
      // There may be no listener yet. The supervisor also checks its parent.
    }
  };
  signal?.addEventListener('abort', revoke, { once: true });
  try {
    signal?.throwIfAborted();
    const helper = childPath(directory, 'ask');
    await writeFile(helper, askpass, { mode: 0o700, flag: 'wx' });
    signal?.throwIfAborted();
    const result = await base.run(
      '/usr/bin/perl',
      ['-T', '-e', superviseSudo, '--', directory, validate ? '1' : '0', program, ...args],
      {
        ...options,
        env: { ...options?.env, SUDO_ASKPASS: helper },
        input: `${password}\n${options?.input ?? ''}`,
      },
    );
    const answered = validate && (await base.stat(childPath(directory, 'answered'))) !== null;
    return { result, answered };
  } finally {
    signal?.removeEventListener('abort', revoke);
    await base.remove(directory);
  }
}

export function withSudo(base: Executor, password: string, signal?: AbortSignal): Executor {
  const authorization: { value?: string } = { value: password };
  signal?.addEventListener(
    'abort',
    () => {
      delete authorization.value;
    },
    { once: true },
  );
  return {
    ...base,
    sudoAuthorized: true,
    run: async (program, args, options) => {
      if (signal?.aborted || !authorization.value) {
        throw new Error('sudo authorization ended');
      }
      const secret = authorization.value;
      try {
        const { result } = await supervised(
          base,
          authorization.value,
          false,
          program,
          args,
          options,
          signal,
        );
        if (!result) {
          return undefined;
        }
        // The supervisor lets go of its program, with this exit, once the authorization ends.
        if (signal?.aborted && result.code === 125) {
          throw new OutcomeUnknownError();
        }
        return {
          ...result,
          stdout: result.stdout.replaceAll(secret, '…'),
          stderr: result.stderr.replaceAll(secret, '…'),
        };
      } catch (error) {
        if (error instanceof OutcomeUnknownError || error instanceof ProgramTimedOutError) {
          throw error;
        }
        throw new Error('could not run the authorized program', { cause: error });
      }
    },
  };
}

export type Validation =
  | { executor: Executor }
  | { reason: 'sudo-password-refused' | 'sudo-validation-failed' };

/**
 * Validates `password` once and gives the executor of the run it came with. A password that sudo
 * does not ask for is dropped unused: under full passwordless sudo nothing needs it, and otherwise
 * only the work that still needs one fails.
 */
export async function authorizeSudo(
  base: Executor,
  password: string,
  signal: AbortSignal,
): Promise<Validation> {
  if ((await checkFullPasswordlessSudo(base)) === 'allowed') {
    return { executor: discoveryExecutor(base) };
  }
  try {
    const { result, answered } = await supervised(
      base,
      password,
      true,
      '/usr/bin/sudo',
      [...asRoot, '-v'],
      { isolated: true, timeoutMs: 30000 },
      signal,
    );
    if (answered && result?.code === 0 && !signal.aborted) {
      return { executor: withSudo(base, password, signal) };
    }
    if (!answered && result?.code === 0 && !signal.aborted) {
      return { executor: discoveryExecutor({ ...base, sudoUnconfirmed: true }) };
    }
    if (answered && result?.code === 1) {
      return { reason: 'sudo-password-refused' };
    }
  } catch {
    // A launch failure, interruption or timeout says nothing about the password.
  }
  return { reason: 'sudo-validation-failed' };
}
