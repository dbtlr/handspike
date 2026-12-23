import { chmodSync, mkdirSync, rmSync } from 'node:fs';

import { takeExclusiveLock } from '@handspike/service/exclusive-lock.js';
import { EX_TEMPFAIL, EX_UNAVAILABLE, FatalError } from '@loomcli/core';

import { serveFolder, serveLockFile, serveSocketFile } from './paths.js';

// The serving Hub's side of its local socket: the folder beside the database, the lock
// that lets one Hub serve a database, and the socket a Hub command hands its work to.

/**
 * Another process holds the lock of the serve folder: a Hub that serves, or a command that changes a
 * database in the folder. The lock does not say which.
 */
export class HubAlreadyServingError extends FatalError {
  static override readonly code = 'hub-already-serving';
  static override readonly exitCode = EX_TEMPFAIL;

  constructor(lock: string) {
    super(
      `Another handspike-hub process holds the lock ${lock}: a Hub that uses this folder, or a command that is changing a database in it. This command did not change the database. Run it again in a moment. If it refuses again, stop the Hub that uses this folder, then run it again.`,
    );
    this.name = 'HubAlreadyServingError';
  }
}

/** The longest path of a Unix socket the operating systems allow, in bytes. */
const socketPathLimits = { darwin: 103, linux: 107 } as const;

/** The Hub could not listen on its local socket. */
export class LocalSocketError extends FatalError {
  static override readonly code = 'local-socket-failed';
  static override readonly exitCode = EX_UNAVAILABLE;

  constructor(socket: string, cause: unknown) {
    const bytes = Buffer.byteLength(socket);
    const limit =
      bytes > socketPathLimits.darwin
        ? ` A Unix socket's path is limited to ${String(socketPathLimits.darwin)} bytes on macOS and ${String(socketPathLimits.linux)} on Linux, and this one has ${String(bytes)}: give --database a shorter path.`
        : '';
    super(
      `The Hub cannot listen on its local socket ${socket}: ${cause instanceof Error ? cause.message : String(cause)}.${limit}`,
    );
    this.name = 'LocalSocketError';
  }
}

/** The serve folder a Hub holds the lock of, until it releases it. */
export type ServeFolder = {
  readonly folder: string;
  /** The local socket's file, which no listener holds yet. */
  readonly socket: string;
  readonly release: () => void;
};

/**
 * Claims the serve folder of the database at `databasePath`, which must exist: makes the folder
 * for its owner alone, setting the mode of one that exists with another, takes its lock at once or
 * throws `HubAlreadyServingError` naming it, and, with the lock held, removes a socket file a Hub
 * that died left behind.
 */
export function claimServeFolder(databasePath: string): ServeFolder {
  const folder = serveFolder(databasePath);
  mkdirSync(folder, { mode: 0o700, recursive: true });
  chmodSync(folder, 0o700);
  const lockFile = serveLockFile(folder);
  const lock = takeExclusiveLock(lockFile);
  if (lock === undefined) {
    throw new HubAlreadyServingError(lockFile);
  }
  const socket = serveSocketFile(folder);
  try {
    rmSync(socket, { force: true });
  } catch (error) {
    lock.release();
    throw error;
  }
  return { folder, release: lock.release, socket };
}

/** The local socket's listener. */
export type LocalListener = {
  /** Stops taking connections, and lets the open ones finish; resolves when they have. */
  readonly drain: () => Promise<void>;
  /** Closes every connection left and removes the socket's file. */
  readonly close: () => Promise<void>;
};

/**
 * Listens on the Unix socket `socket` and serves HTTP there with `fetch`, with no idle timeout,
 * since the work a command hands over can take minutes. Throws `LocalSocketError` naming the path,
 * and the operating systems' limit on its length when it passes it, when it cannot bind.
 */
export function listenLocally(
  socket: string,
  fetch: (request: Request) => Response | Promise<Response>,
): LocalListener {
  let server: Bun.Server<undefined>;
  try {
    const options: Bun.Serve.Options<undefined> = { fetch, unix: socket };
    // Bun's types allow `idleTimeout` only beside a hostname and a port, but it governs a Unix
    // socket too: without it, Bun closes a request that has not answered in 10 seconds.
    Object.assign(options, { idleTimeout: 0 });
    server = Bun.serve(options);
  } catch (error) {
    throw new LocalSocketError(socket, error);
  }
  return {
    close: async () => {
      await server.stop(true);
      rmSync(socket, { force: true });
    },
    drain: async () => server.stop(false),
  };
}
