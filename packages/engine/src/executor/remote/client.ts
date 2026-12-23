import type { z } from 'zod';

import type { Executor, RunOptions } from '../executor.js';
import { executorPath } from '../path.js';
import type { Channel } from './channel.js';
import { lineLimit as protocolLineLimit } from './lines.js';
import { answerSchema, callSchema, helloSchema, valueSchemas } from './protocol.js';
import type { Call } from './protocol.js';

// The client side of the remote executor protocol (protocol.ts): an Executor whose methods are
// carried out by an `executor` command at the other end of a Channel.

/** The `executor` command serves another handspike version, so no call is sent. */
export class VersionMismatchError extends Error {
  readonly expected: string;
  readonly served: string;

  constructor(expected: string, served: string) {
    super(
      `The executor command serves handspike ${served}, not ${expected}, so the session is ended before any call.`,
    );
    this.name = 'VersionMismatchError';
    this.expected = expected;
    this.served = served;
  }
}

/**
 * The `executor` command sent a line that is not a message the client accepts, or the lines could
 * not be read. The session is over.
 */
export class BrokenSessionError extends Error {
  constructor(options?: ErrorOptions) {
    super('The executor command sent a line that is not a message the protocol accepts.', options);
    this.name = 'BrokenSessionError';
  }
}

/**
 * The session ended before the call was answered: the command's output ended, as when the
 * connection is lost, the session broke, or it was closed before the call was made.
 */
export class SessionEndedError extends Error {
  constructor(options?: ErrorOptions) {
    super('The executor session ended before the call was answered.', options);
    this.name = 'SessionEndedError';
  }
}

/** A call's arguments do not fit the protocol, so it is not sent and rejects alone. */
export class InvalidCallError extends TypeError {
  constructor(method: string, problem: string) {
    super(`EINVAL: the arguments of ${method} do not fit the executor protocol: ${problem}`);
    this.name = 'InvalidCallError';
  }
}

export type RemoteExecutor = Executor & {
  /** The managed account proves the current pairing without sending the credential store. */
  pairingProof: (state: string, challenge: string) => Promise<string | null>;
};

/** One session with an `executor` command. */
export type RemoteExecutorSession = {
  /** The executor the session serves, with the home `hello` named. */
  executor: RemoteExecutor;
  /**
   * Ends what the client sends, which asks the command to end its programs and answer every
   * pending call, then resolves once the command's output has ended. A cancelled run resolves
   * with its program's exit code.
   */
  close: () => Promise<void>;
  /**
   * Resolves when the command's output ends, and rejects with `BrokenSessionError` when it sends
   * a line the client cannot read.
   */
  ended: Promise<void>;
};

/** A call as the client builds it, before it is given an id. */
type CallBody = Call extends infer C ? (C extends Call ? Omit<C, 'id'> : never) : never;

type Waiting = {
  /** Resolves the call with the answer's value, or says the value does not fit. */
  accept: (value: unknown) => boolean;
  reject: (error: Error) => void;
};

/** The message a line holds, or undefined when the line is not one that fits the schema. */
function readMessage<T>(line: string, schema: z.ZodType<T>): T | undefined {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return undefined;
  }
  const parsed = schema.safeParse(message);
  return parsed.success ? parsed.data : undefined;
}

/** Whether `home` is a path as the path rule gives it, as an Executor's home is. */
function isRulePath(home: string): boolean {
  try {
    return executorPath(home) === home;
  } catch {
    return false;
  }
}

/** The error a call rejects with, keeping the Node.js error code the far side reported. */
function remoteError(failure: { message: string; code?: string | undefined }): Error {
  const error = new Error(failure.message);
  return failure.code === undefined ? error : Object.assign(error, { code: failure.code });
}

const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');
const wireContent = (content: string | Uint8Array) =>
  typeof content === 'string' ? content : { base64: base64(content) };
const bytesOf = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'base64'));

function wireRunOptions(options: RunOptions | undefined) {
  if (options === undefined) {
    return undefined;
  }
  return {
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.isolated === undefined ? {} : { isolated: options.isolated }),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.input === undefined ? {} : { input: options.input }),
    // Own names only, `__proto__` included, in order.
    ...(options.env === undefined ? {} : { env: Object.entries(options.env) }),
  };
}

const wireFollow = (options: { follow?: boolean } | undefined) =>
  options?.follow === undefined ? {} : { options: { follow: options.follow } };

/**
 * Opens a session over the channel: reads `hello`, and stops with `VersionMismatchError` unless
 * the command serves `version`, before any call is sent. The server applies the path rule to
 * every path, so the client sends each path as given. Each call is checked with `callSchema`
 * before it is sent, and each answer's value with the schema for its method.
 */
export async function openRemoteExecutor(
  channel: Channel,
  version: string,
  /** The most bytes a call line may hold, the protocol's `lineLimit` unless a test sets less. */
  lineLimit = protocolLineLimit,
): Promise<RemoteExecutorSession> {
  const lines = channel.lines[Symbol.asyncIterator]();
  let channelEnded = false;
  const endChannel = (): void => {
    if (!channelEnded) {
      channelEnded = true;
      channel.end();
    }
  };
  const refuse = async (error: Error): Promise<never> => {
    endChannel();
    await lines.return?.();
    throw error;
  };

  let first: IteratorResult<string>;
  try {
    first = await lines.next();
  } catch (error) {
    endChannel();
    throw new BrokenSessionError({ cause: error });
  }
  if (first.done === true) {
    endChannel();
    throw new SessionEndedError();
  }
  const hello = readMessage(first.value, helloSchema);
  if (hello === undefined || !isRulePath(hello.home)) {
    return refuse(new BrokenSessionError());
  }
  if (hello.version !== version) {
    return refuse(new VersionMismatchError(version, hello.version));
  }

  const waiting = new Map<number, Waiting>();
  let nextId = 0;
  /** Set once the session is over: why every later call rejects. */
  let over: { cause: Error | undefined } | undefined;

  const finish = (cause: Error | undefined): void => {
    over ??= { cause };
    for (const call of waiting.values()) {
      call.reject(new SessionEndedError(cause === undefined ? undefined : { cause }));
    }
    waiting.clear();
    endChannel();
  };

  /** Settles the call a line answers; false when the line is not an answer the client accepts. */
  const settle = (line: string): boolean => {
    const answer = readMessage(line, answerSchema);
    const call = answer === undefined ? undefined : waiting.get(answer.id);
    if (answer === undefined || call === undefined) {
      return false;
    }
    if (answer.ok && !call.accept(answer.value)) {
      return false;
    }
    waiting.delete(answer.id);
    if (!answer.ok) {
      call.reject(remoteError(answer.error));
    }
    return true;
  };

  const ended = (async () => {
    let broken: BrokenSessionError | undefined;
    try {
      for (let next = await lines.next(); next.done !== true; next = await lines.next()) {
        if (!settle(next.value)) {
          broken = new BrokenSessionError();
          await lines.return?.();
          break;
        }
      }
    } catch (error) {
      broken = new BrokenSessionError({ cause: error });
    }
    finish(broken);
    if (broken !== undefined) {
      throw broken;
    }
  })();
  // Marked handled here, so a session nobody awaits the end of never raises an unhandled rejection.
  // oxlint-disable-next-line promise/prefer-await-to-then -- nothing here waits for the end.
  ended.catch(() => undefined);

  function request<T>(body: CallBody, schema: z.ZodType<T>): Promise<T> {
    if (over !== undefined || channelEnded) {
      return Promise.reject(
        new SessionEndedError(over?.cause === undefined ? undefined : { cause: over.cause }),
      );
    }
    const id = nextId;
    nextId += 1;
    const checked = callSchema.safeParse({ ...body, id });
    if (!checked.success) {
      const problem = checked.error.issues
        .map((issue) => `${issue.path.join('.') || 'call'}: ${issue.message}`)
        .join('; ');
      return Promise.reject(new InvalidCallError(body.method, problem));
    }
    const line = JSON.stringify(checked.data);
    const size = Buffer.byteLength(line);
    if (size > lineLimit) {
      // The server would end the session on it, failing every other call too.
      return Promise.reject(
        new InvalidCallError(
          body.method,
          `the call is ${size} bytes, more than the ${lineLimit} one message carries`,
        ),
      );
    }
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    waiting.set(id, {
      accept: (value) => {
        const parsed = schema.safeParse(value);
        if (parsed.success) {
          resolve(parsed.data);
        }
        return parsed.success;
      },
      reject,
    });
    channel.send(line);
    return promise;
  }

  const executor: RemoteExecutor = {
    pairingProof: async (state, challenge) =>
      request({ method: 'pairingProof', state, challenge }, valueSchemas.pairingProof),
    home: hello.home,
    temporaryDirectory: async () =>
      request({ method: 'temporaryDirectory' }, valueSchemas.temporaryDirectory),
    run: async (program, args, options) => {
      const result = await request(
        { method: 'run', program, args: [...args], options: wireRunOptions(options) },
        valueSchemas.run,
      );
      return result ?? undefined;
    },
    readFile: async (path, options) => {
      const bytes = await request(
        {
          method: 'readFile',
          path,
          ...(options?.maxBytes === undefined ? {} : { options: { maxBytes: options.maxBytes } }),
        },
        valueSchemas.readFile,
      );
      return bytes === null ? null : bytesOf(bytes.base64);
    },
    stat: async (path, options) =>
      request({ method: 'stat', path, ...wireFollow(options) }, valueSchemas.stat),
    list: async (path) => request({ method: 'list', path }, valueSchemas.list),
    physicalPath: async (path, options) =>
      request({ method: 'physicalPath', path, ...wireFollow(options) }, valueSchemas.physicalPath),
    writeFile: async (path, content, mode) => {
      await request(
        { method: 'writeFile', path, content: wireContent(content), mode },
        valueSchemas.writeFile,
      );
    },
    guardedChange: async (path, expected, next, backup) => {
      const wire =
        next && 'content' in next ? { ...next, content: wireContent(next.content) } : next;
      await request(
        { method: 'guardedChange', path, expected, next: wire, backup },
        valueSchemas.guardedChange,
      );
    },
    writeLink: async (path, target) => {
      await request({ method: 'writeLink', path, target }, valueSchemas.writeLink);
    },
    unlink: async (path) => {
      await request({ method: 'unlink', path }, valueSchemas.unlink);
    },
    copy: async (from, to) => {
      await request({ method: 'copy', from, to }, valueSchemas.copy);
    },
    move: async (from, to) => {
      await request({ method: 'move', from, to }, valueSchemas.move);
    },
    remove: async (path) => {
      await request({ method: 'remove', path }, valueSchemas.remove);
    },
  };

  return {
    executor,
    close: async () => {
      endChannel();
      await ended.catch(() => undefined);
    },
    ended,
  };
}
