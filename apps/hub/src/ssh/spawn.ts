// Loom 0.20's `host.spawn` cannot stream a running child's standard input (Loom seed LM-s110): it
// takes the whole input up front. A session with the far `executor` command writes each call as it
// comes, so this one file starts `ssh`, and only `ssh`, with Bun's own spawn. When Loom's
// `host.spawn` can stream input, the swap to it touches only this file. The lint rule against
// bypassing Loom's host is off for this file alone (vite.config.ts).

import { constants } from 'node:os';

/** Where one `ssh` reads its input from. */
export type SshInput =
  /** A stream the caller writes to as it goes, and ends. */
  | { kind: 'stream' }
  /** A file's bytes, streamed after `before` when given, then the end of input. */
  | { kind: 'file'; path: string; before?: string }
  /** These bytes, then the end of input. */
  | { kind: 'bytes'; bytes: string | Uint8Array }
  /** No input: the input is ended at once. */
  | { kind: 'none' };

/** A running `ssh`. */
export type SshProcess = {
  /** Writes to its input; does nothing once the input ended or `ssh` exited. */
  write: (text: string) => void;
  /** Ends its input; does nothing when it already ended. */
  end: () => void;
  /** Its standard output. */
  stdout: ReadableStream<Uint8Array>;
  /** Its standard error, whole, once it ends. */
  stderr: Promise<string>;
  /** Its exit code once it ended, 128 plus the signal's number when a signal ended it. */
  exited: Promise<number>;
  /** Sends SIGTERM by default, or SIGKILL at a deadline. Does nothing once it exited. */
  kill: (signal?: 'SIGTERM' | 'SIGKILL') => void;
};

/**
 * Starts `ssh`, found on the `PATH` of `env`, with these arguments, in `cwd`, with exactly the
 * environment `env`.
 */
export function startSsh(
  args: readonly string[],
  options: { cwd: string; env: Readonly<Record<string, string>>; input: SshInput },
): SshProcess {
  const { input } = options;
  const child = Bun.spawn({
    cmd: ['ssh', ...args],
    cwd: options.cwd,
    env: { ...options.env },
    stderr: 'pipe',
    stdin: stdinOf(input),
    stdout: 'pipe',
  });
  const sink = typeof child.stdin === 'object' && input.kind === 'stream' ? child.stdin : undefined;
  let open = sink !== undefined;

  /** Runs a step on the input, which counts as ended once a step fails. */
  async function onInput(step: () => unknown): Promise<void> {
    try {
      await step();
    } catch {
      // `ssh` ended its input: what it did not read is lost, as when the connection is lost.
      open = false;
    }
  }

  async function exitCode(): Promise<number> {
    const code = await child.exited;
    open = false;
    const signal = child.signalCode;
    return signal === null ? code : 128 + signalNumber(signal);
  }

  return {
    end: () => {
      if (!open || sink === undefined) {
        return;
      }
      open = false;
      void onInput(() => sink.end());
    },
    exited: exitCode(),
    kill: (signal = 'SIGTERM') => {
      child.kill(signal);
    },
    stderr: tailOf(child.stderr),
    stdout: child.stdout,
    write: (text) => {
      if (!open || sink === undefined) {
        return;
      }
      void onInput(async () => {
        await sink.write(text);
        await sink.flush();
      });
    },
  };
}

/** How much of a child's standard error is kept: its last part, which holds the reason it failed. */
const stderrTail = 64 * 1024;

/**
 * The last `stderrTail` bytes of a stream, as text, or what was read of it when it fails. A
 * long-lived child that keeps writing never grows the Hub's memory past that.
 */
async function tailOf(stream: ReadableStream<Uint8Array>): Promise<string> {
  const chunks: Uint8Array[] = [];
  let held = 0;
  try {
    for await (const chunk of stream) {
      chunks.push(chunk);
      held += chunk.length;
      // Whole chunks are dropped from the front while what is left still holds the tail.
      while (chunks.length > 1 && held - (chunks[0]?.length ?? 0) >= stderrTail) {
        held -= chunks.shift()?.length ?? 0;
      }
    }
  } catch {
    // What was read is kept.
  }
  const kept = Buffer.concat(chunks);
  return new TextDecoder().decode(kept.subarray(Math.max(0, kept.length - stderrTail)));
}

/**
 * The text, then the file's bytes, as one stream. A `Blob` made of a string and a `Bun.file` reaches
 * a child's input as the string alone, so the file is read as a stream after it.
 */
function streamAfter(before: string, path: string): ReadableStream<Uint8Array> {
  const file = Bun.file(path).stream()[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async cancel() {
      await file.return?.();
    },
    async pull(controller) {
      const next = await file.next();
      if (next.done === true) {
        controller.close();
      } else {
        controller.enqueue(next.value);
      }
    },
    start(controller) {
      controller.enqueue(new TextEncoder().encode(before));
    },
  });
}

function stdinOf(input: SshInput): 'pipe' | 'ignore' | Blob | ReadableStream<Uint8Array> {
  switch (input.kind) {
    case 'stream': {
      return 'pipe';
    }
    case 'file': {
      // Streamed, never handed over as a `Bun.file`: Bun makes an empty file where one is missing.
      return streamAfter(input.before ?? '', input.path);
    }
    case 'bytes': {
      return new Blob([input.bytes]);
    }
    case 'none': {
      return 'ignore';
    }
    default: {
      const unknown: never = input;
      return unknown;
    }
  }
}

function signalNumber(signal: NodeJS.Signals | number): number {
  return typeof signal === 'number' ? signal : constants.signals[signal];
}
