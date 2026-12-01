import { lstatSync } from 'node:fs';

// Small reads of the file system that the Agent's state and LaunchDaemon code share.

/** The code of a Node.js system error, such as `ENOENT`, or `undefined` for any other value. */
export function errorCode(error: unknown): unknown {
  return error instanceof Error && 'code' in error ? error.code : undefined;
}

/** Whether anything, a dangling link included, sits at `path`. */
export function occupied(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return false;
    }
    throw error;
  }
}
