import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';

// Small reads of the file system that the Agent's state and LaunchDaemon code share.

/** The code of a Node.js system error, such as `ENOENT`, or `undefined` for any other value. */
export function errorCode(error: unknown): unknown {
  return error instanceof Error && 'code' in error ? error.code : undefined;
}

/** The code of a Node.js system error as text for a message, or `unknown` for any other value. */
export function errorCodeText(error: unknown): string {
  const code = errorCode(error);
  return typeof code === 'string' ? code : 'unknown';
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

/** What `readStateJson` found: no file, a file it cannot use and why, or the JSON value it holds. */
export type StateJson =
  | { readonly kind: 'missing' }
  | { readonly kind: 'unusable'; readonly reason: string }
  | { readonly kind: 'json'; readonly value: unknown };

/**
 * Reads the small JSON file of the state folder at `path`, such as the capture scope the Hub last
 * gave. It opens it without following a link or blocking, and checks it on the descriptor, so a
 * FIFO reads as unusable instead of hanging the start. A file that is not UTF-8 or not JSON is
 * unusable too. Never throws.
 */
export function readStateJson(path: string): StateJson {
  let text: string;
  try {
    const descriptor = openSync(
      path,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    try {
      if (!fstatSync(descriptor).isFile()) {
        return { kind: 'unusable', reason: 'it is not a file' };
      }
      text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(descriptor));
    } finally {
      closeSync(descriptor);
    }
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return { kind: 'missing' };
    }
    return { kind: 'unusable', reason: error instanceof Error ? error.message : String(error) };
  }
  try {
    return { kind: 'json', value: JSON.parse(text) };
  } catch {
    return { kind: 'unusable', reason: 'it is not JSON' };
  }
}
