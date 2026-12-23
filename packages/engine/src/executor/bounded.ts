import type { Host } from '@loomcli/core';

/** A program was told to stop, and nothing shows that it did, so it may still change the Node. */
export class OutcomeUnknownError extends Error {
  constructor(message = 'the program did not stop when told to, so it may still run') {
    super(message);
    this.name = 'OutcomeUnknownError';
  }
}

/**
 * A program passed its limit and ended when told to. Nothing looked at the programs it started, so
 * one that changes the Node leaves its outcome unknown (`unknownAtLimit`).
 */
export class ProgramTimedOutError extends Error {
  constructor() {
    super('program timed out');
    this.name = 'ProgramTimedOutError';
  }
}

/** Runs a program that changes the Node, whose outcome is unknown when it passes its limit. */
export async function unknownAtLimit<T>(change: Promise<T>): Promise<T> {
  try {
    return await change;
  } catch (error) {
    // A program that asked for a password can have gone on without it.
    const reason = error instanceof Error && error.cause !== undefined ? error.cause : error;
    if (reason instanceof ProgramTimedOutError) {
      throw new OutcomeUnknownError(
        'the program reached its time limit, and a program it started may still run',
      );
    }
    throw error;
  }
}

// How long a program has to stop what it started, once told to, before it is killed.
const graceMs = 2000;

// The executor's outer signal (for instance a drift pass) can end this call earlier.
// Give the child a chance to stop its job before forcing it to exit. A descendant
// holding a pipe open must never keep the next check-in waiting. A program that had to be killed,
// or that runs as root and cannot be, leaves open what became of the programs it started.
export async function boundedExit(
  child: ReturnType<Host['spawn']>,
  signal: AbortSignal,
  timeoutMs: number,
) {
  let force: ReturnType<typeof setTimeout> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let killed = false;
  const stop = () => {
    if (force !== undefined) {
      return;
    }
    child.kill('SIGTERM');
    force = setTimeout(() => {
      killed = true;
      child.kill('SIGKILL');
      child.abandon();
    }, graceMs);
  };
  // Node.js timers past the signed 32-bit limit fire immediately.
  const schedule = (remaining: number) => {
    const delay = Math.min(remaining, 2_147_483_647);
    timer = setTimeout(() => {
      if (delay === remaining) {
        stop();
      } else {
        schedule(remaining - delay);
      }
    }, delay);
  };
  if (signal.aborted) {
    stop();
  } else {
    signal.addEventListener('abort', stop, { once: true });
  }
  schedule(timeoutMs);
  try {
    const exit = await child.exited;
    if (killed) {
      throw new OutcomeUnknownError();
    }
    signal.throwIfAborted();
    if (force !== undefined) {
      throw new ProgramTimedOutError();
    }
    return exit;
  } finally {
    clearTimeout(force);
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}
