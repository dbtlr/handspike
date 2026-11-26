import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, openSync } from 'node:fs';

export type CommandResult = { code: number; stdout: string; stderr: string };

export type RunOptions = {
  /** Written to the command's standard input, then closed. */
  stdin?: string;
  /** Added to the environment the command inherits. */
  env?: Record<string, string>;
  timeoutMs?: number;
  /** Kills the command when it aborts. */
  signal?: AbortSignal;
};

/** A process left running after the rig returns, such as `tart run`. */
export type Launched = {
  /** Resolves with the exit code if the process ends. */
  exited: Promise<number>;
};

/**
 * Everything the rig does to the Mac goes through a Host, so tests can stand in for Tart and SSH.
 */
export type Host = {
  run: (argv: readonly string[], options?: RunOptions) => Promise<CommandResult>;
  /** Start a process that outlives this one, with its output appended to `logFile`. */
  launch: (argv: readonly string[], logFile: string) => Launched;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
};

async function run(argv: readonly string[], options: RunOptions = {}): Promise<CommandResult> {
  const proc = Bun.spawn({
    cmd: [...argv],
    env: { ...process.env, ...options.env },
    stderr: 'pipe',
    stdin: options.stdin === undefined ? 'ignore' : new Blob([options.stdin]),
    stdout: 'pipe',
    ...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stderr, stdout };
}

function launch(argv: readonly string[], logFile: string): Launched {
  const [command, ...args] = argv;
  if (command === undefined) {
    throw new Error('launch needs a command');
  }
  const log = openSync(logFile, 'a', 0o600);
  try {
    const child = spawn(command, args, { detached: true, stdio: ['ignore', log, log] });
    const exited = (async () => {
      try {
        const [code]: unknown[] = await once(child, 'exit');
        return typeof code === 'number' ? code : 1;
      } catch {
        // The command could not be started.
        return 127;
      }
    })();
    child.unref();
    return { exited };
  } finally {
    closeSync(log);
  }
}

export const systemHost: Host = {
  launch,
  now: () => Date.now(),
  run,
  sleep: (ms) => Bun.sleep(ms),
};
