import type { Host } from '@loomcli/core';

// The executor's outer signal (for instance a drift pass) can end this call earlier.
// Give the child a chance to stop its job before forcing it to exit. A descendant
// holding a pipe open must never keep the next check-in waiting.
export async function boundedExit(
  child: ReturnType<Host['spawn']>,
  signal: AbortSignal,
  timeoutMs: number,
) {
  let force: ReturnType<typeof setTimeout> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (force !== undefined) {
      return;
    }
    child.kill('SIGTERM');
    force = setTimeout(() => {
      child.kill('SIGKILL');
      child.abandon();
    }, 250);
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
    signal.throwIfAborted();
    if (force !== undefined) {
      throw new Error('program timed out');
    }
    return exit;
  } finally {
    clearTimeout(force);
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}
