import { EX_CONFIG, FatalError } from '@loomcli/core';

// The form of the Agent's add-only files: the credential store and the update record. Every version
// of the Agent reads them, and none ever moves them aside (ADR-0040), so their form changes only by
// adding:
//
// - A file is one JSON object, written as UTF-8. An empty file's content is `{}`.
// - Every key, at every depth, matches `keyGrammar`. A key outside it makes the file unreadable; it
//   is never dropped. So no key such as `__proto__` can be lost by a rewrite.
// - Each key belongs to the version that added it. A later version may add a key, and may add a key
//   inside an object it added. No version removes, renames, or retypes a key.
// - A reader ignores a key it does not know, and a writer keeps every key it does not know, as it
//   read it. So an Agent put back to an earlier version, which rewrites the file, still hands a
//   later version's keys back when the Hub brings the Agent forward again.
//
// A write is crash-safe: a power loss leaves the old file or the new one, never half of one.

/** The grammar of every key in an add-only file. */
export const keyGrammar = /^[a-z][a-z0-9_]*$/u;

/** A value an add-only file holds: JSON whose every object key matches `keyGrammar`. */
export type AddOnlyValue =
  | null
  | boolean
  | number
  | string
  | readonly AddOnlyValue[]
  | { readonly [key: string]: AddOnlyValue };

/** One add-only file's top-level object. */
export type AddOnlyObject = Readonly<Record<string, AddOnlyValue>>;

/**
 * An add-only file cannot be read: it is not JSON, not an object, holds a key outside `keyGrammar`,
 * or is not readable by the Agent's account. The Agent does not start, and does not move the file
 * aside, since every version must read it. `remedy` says what to do for that file.
 */
export class AddOnlyFileUnreadableError extends FatalError {
  static override readonly code = 'state-file-unreadable';
  static override readonly exitCode = EX_CONFIG;

  constructor(path: string, cause: string, remedy: string) {
    super(`The Agent cannot read ${path}: ${cause}. ${remedy}`);
    this.name = 'AddOnlyFileUnreadableError';
  }
}

/**
 * Reads the file at `path`. A missing file reads as `{}` and is not created. Throws
 * `AddOnlyFileUnreadableError`, with `remedy`, for any other file it cannot read as an add-only
 * object. The file's mode is set to 0600 first when it is the Agent's.
 */
export function readAddOnlyFile(_path: string, _remedy: string): AddOnlyObject {
  throw new Error('not implemented');
}

/**
 * Writes `value` to `path` whole:
 *
 * 1. Opens a new temporary file beside it, `<name>.tmp-<random>`, with `O_CREAT | O_EXCL` and mode
 *    0600, so it never opens a file or link already there.
 * 2. Writes the JSON and `fsync`s the file.
 * 3. Renames it over `path`.
 * 4. `fsync`s the folder, so the rename itself survives a power loss.
 *
 * Throws `TypeError` for a key outside `keyGrammar` or a value JSON cannot carry exactly, writing
 * nothing. A caller changes a file by reading it, changing the keys it owns, and writing the result.
 * The writes are synchronous, so two writes in one process never interleave; the state folder's
 * lock keeps every other process out.
 */
export function writeAddOnlyFile(_path: string, _value: AddOnlyObject): void {
  throw new Error('not implemented');
}
