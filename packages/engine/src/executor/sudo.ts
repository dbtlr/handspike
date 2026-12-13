import { unlinkSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';

import { askpass, superviseSudo } from './askpass.js';
import type { Executor } from './executor.js';
import { childPath } from './path.js';

export class NeedsSudoError extends Error {
  constructor() {
    super('needs sudo');
    this.name = 'NeedsSudoError';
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
          if (await base.stat(`${helper}.requested`)) {
            throw new NeedsSudoError();
          }
          throw error;
        }
        if (await base.stat(`${helper}.requested`)) {
          throw new NeedsSudoError();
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
        return {
          ...result,
          stdout: result.stdout.replaceAll(secret, '…'),
          stderr: result.stderr.replaceAll(secret, '…'),
        };
      } catch {
        throw new Error('could not run the authorized program');
      }
    },
  };
}

export type Validation =
  | { executor: Executor }
  | { reason: 'sudo-password-refused' | 'sudo-validation-failed' };
export async function authorizeSudo(
  base: Executor,
  password: string,
  signal: AbortSignal,
): Promise<Validation> {
  try {
    const { result, answered } = await supervised(
      base,
      password,
      true,
      '/usr/bin/sudo',
      ['-k', '-A', '-v'],
      { isolated: true, timeoutMs: 30000 },
      signal,
    );
    if (answered && result?.code === 0 && !signal.aborted) {
      return { executor: withSudo(base, password, signal) };
    }
    if (answered && result?.code === 1) {
      return { reason: 'sudo-password-refused' };
    }
  } catch {
    // A launch failure, interruption or timeout says nothing about the password.
  }
  return { reason: 'sudo-validation-failed' };
}
