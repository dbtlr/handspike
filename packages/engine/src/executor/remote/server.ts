import type { z } from 'zod';

import { pairingProof, readAgentStore } from '../../formulas/adoption/pairing.js';
import type { Executor, RunOptions } from '../executor.js';
import { lineLimit } from './lines.js';
import { callSchema } from './protocol.js';
import type { Call, Hello, valueSchemas } from './protocol.js';

// The server side of the remote executor protocol (protocol.ts): what the `executor` command runs
// to serve the local executor over its standard input and output.

/**
 * The session ended on a line that is not a call the server accepts, or on input it could not
 * read. The error never holds the line: the line before the protocol may be a sudo password.
 */
export class UnreadableCallError extends Error {
  constructor() {
    super('The executor session ended on a line that is not a call it accepts.');
    this.name = 'UnreadableCallError';
  }
}

export type ServeExecutorOptions = {
  /** The handspike version of this build, sent in `hello`. */
  version: string;
  /**
   * Makes the executor to serve, given the signal the server aborts when its input ends, which
   * ends every program the executor started, as cancelling a run does.
   */
  executor: (signal: AbortSignal) => Executor;
  /** The lines the client sends, without their newlines. */
  input: AsyncIterable<string>;
  /** Sends one line; the caller adds the newline. */
  send: (line: string) => void;
  /** The most bytes an answer line may hold, `lineLimit` unless a test sets less. */
  lineLimit?: number;
};

type Value = { [M in Call['method']]: z.input<(typeof valueSchemas)[M]> }[Call['method']];
type Failure = { message: string; code?: string };

/** The call a line holds, or undefined when it holds none the protocol accepts. */
function readCall(line: string): Call | undefined {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return undefined;
  }
  const parsed = callSchema.safeParse(message);
  return parsed.success ? parsed.data : undefined;
}

/** The variables of a run, each name an own property of the object, `__proto__` included. */
function variables(pairs: readonly (readonly [string, string])[]): Record<string, string> {
  return Object.fromEntries(pairs);
}

type RunCall = Extract<Call, { method: 'run' }>;

function runOptions(options: RunCall['options']): RunOptions | undefined {
  if (options === undefined) {
    return undefined;
  }
  return {
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.isolated === undefined ? {} : { isolated: options.isolated }),
    cwd: options.cwd,
    input: options.input,
    env: options.env === undefined ? undefined : variables(options.env),
  };
}

const follow = (options: { follow?: boolean | undefined } | undefined) =>
  options?.follow === undefined ? undefined : { follow: options.follow };

const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');
const contentOf = (content: Extract<Call, { method: 'writeFile' }>['content']) =>
  typeof content === 'string' ? content : new Uint8Array(Buffer.from(content.base64, 'base64'));

/** Carries out one call on the executor, and gives what it resolves as the answer's `value`. */
async function perform(executor: Executor, call: Call): Promise<Value> {
  switch (call.method) {
    case 'run': {
      const result = await executor.run(call.program, call.args, runOptions(call.options));
      return result === undefined
        ? null
        : { code: result.code, stdout: result.stdout, stderr: result.stderr };
    }
    case 'pairingProof': {
      // The SSH helper reads locally. Never return a store, its diagnostic or either credential.
      try {
        const store = await readAgentStore(executor, call.state);
        return store.kind === 'paired' ? pairingProof(call.challenge, store.node, store) : null;
      } catch {
        return null;
      }
    }
    case 'readFile': {
      const bytes = await executor.readFile(call.path, call.options);
      return bytes === null ? null : { base64: base64(bytes) };
    }
    case 'stat': {
      return executor.stat(call.path, follow(call.options));
    }
    case 'temporaryDirectory': {
      return executor.temporaryDirectory();
    }
    case 'list': {
      return executor.list(call.path);
    }
    case 'physicalPath': {
      return executor.physicalPath(call.path, follow(call.options));
    }
    case 'writeFile': {
      await executor.writeFile(call.path, contentOf(call.content), call.mode);
      return null;
    }
    case 'guardedChange': {
      const { next } = call;
      await executor.guardedChange(
        call.path,
        call.expected,
        next && 'content' in next ? { ...next, content: contentOf(next.content) } : next,
        call.backup,
      );
      return null;
    }
    case 'writeLink': {
      await executor.writeLink(call.path, call.target);
      return null;
    }
    case 'unlink': {
      await executor.unlink(call.path);
      return null;
    }
    case 'copy': {
      await executor.copy(call.from, call.to);
      return null;
    }
    case 'move': {
      await executor.move(call.from, call.to);
      return null;
    }
    case 'remove': {
      await executor.remove(call.path);
      return null;
    }
    default: {
      const unknownCall: never = call;
      return unknownCall;
    }
  }
}

/** Why a call rejected, keeping the Node.js error code, such as `EACCES`, when it has one. */
function failureOf(error: unknown): Failure {
  const message = error instanceof Error ? error.message : String(error);
  const code =
    typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined;
  return code === undefined ? { message } : { message, code };
}

/**
 * The answer line for one call, which says how the call ended. An answer too large for one line of
 * the protocol fails that call alone, with `EFBIG`, rather than ending the session for every call.
 */
async function answer(executor: Executor, call: Call, limit: number): Promise<string> {
  let line: string;
  try {
    line = JSON.stringify({ id: call.id, ok: true, value: await perform(executor, call) });
  } catch (error) {
    // An error's message, escaped as JSON, can be longer than the call that caused it.
    line = JSON.stringify({ id: call.id, ok: false, error: failureOf(error) });
  }
  const size = Buffer.byteLength(line);
  if (size <= limit) {
    return line;
  }
  return JSON.stringify({
    error: {
      code: 'EFBIG',
      message: `The answer to ${call.method} is ${size} bytes, more than the ${limit} one message of the executor protocol carries.`,
    },
    id: call.id,
    ok: false,
  });
}

/**
 * Serves one session of the protocol: sends `hello`, then reads calls and answers each once, in
 * the order they end, so calls may overlap. When the input ends, it aborts the executor's signal,
 * which ends every program the executor started, answers every pending call, and resolves once
 * all have been answered.
 *
 * A line that is not a call the protocol accepts, or one that reuses the `id` of a call still
 * pending, ends the session as the input's end does, and the server then rejects with
 * `UnreadableCallError`. So does input that cannot be read. The line is never echoed, logged, or
 * put in an error message.
 */
export async function serveExecutor(options: ServeExecutorOptions): Promise<void> {
  const ending = new AbortController();
  const executor = options.executor(ending.signal);
  const hello: Hello = { kind: 'hello', version: options.version, home: executor.home };
  options.send(JSON.stringify(hello));
  const pending = new Map<number, Promise<void>>();
  // A send that throws, as to a closed output, ends nothing else; it is thrown once all are done.
  let sendFailure: { error: unknown } | undefined;
  /** Answers one call, then forgets it; never rejects. */
  const settle = async (call: Call): Promise<void> => {
    // Awaited first, so the call is pending in the map before it is forgotten.
    const line = await answer(executor, call, options.lineLimit ?? lineLimit);
    pending.delete(call.id);
    try {
      options.send(line);
    } catch (error) {
      sendFailure ??= { error };
    }
  };
  let unreadable = false;
  try {
    for await (const line of options.input) {
      const call = readCall(line);
      if (call === undefined || pending.has(call.id)) {
        unreadable = true;
        break;
      }
      pending.set(call.id, settle(call));
    }
  } catch {
    unreadable = true;
  }
  ending.abort();
  await Promise.all(pending.values());
  if (sendFailure !== undefined) {
    throw sendFailure.error;
  }
  if (unreadable) {
    throw new UnreadableCallError();
  }
}
