import { chmodSync, readFileSync } from 'node:fs';

import { canonicalJson } from '@handspike/api/json.js';
import { EX_CONFIG, FatalError } from '@loomcli/core';

import { writeFileDurably } from './durable.js';
import { errorCode } from './file-system.js';

// The form of the Agent's add-only files: the credential store, and the statuses the Agent has not
// yet delivered once runs are built. Every version of the Agent reads them, and none ever moves
// them aside (ADR-0040), so their form changes only by adding:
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
// A write goes through `writeFileDurably` (`./durable.ts`), so a power loss leaves the old file or
// the new one, never half of one, on macOS too.
//
// The update record is not an add-only file: its shape is closed and frozen (`./update-record.ts`).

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

function isPlainObject(value: object): value is Record<string, unknown> {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// Checks that `value` is JSON an add-only file holds, every object key in `keyGrammar`, and returns
// it as that type. Throws `TypeError` naming where the first fault sits, `at` being the path so far.
function checkAddOnly(value: unknown, at: string): AddOnlyValue {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Object.is(value, -0)) {
      throw new TypeError(`${at} is ${String(value)}, which JSON cannot carry exactly.`);
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item: unknown, index) => checkAddOnly(item, `${at}[${index}]`));
  }
  if (typeof value === 'object' && isPlainObject(value)) {
    return checkObject(value, at);
  }
  throw new TypeError(`${at} is not a value JSON carries.`);
}

function checkObject(value: Record<string, unknown>, at: string): AddOnlyObject {
  const checked: Record<string, AddOnlyValue> = {};
  for (const key of Object.keys(value)) {
    if (!keyGrammar.test(key)) {
      throw new TypeError(
        `${at} holds the key ${JSON.stringify(key)}, outside ${String(keyGrammar)}.`,
      );
    }
    Object.defineProperty(checked, key, {
      configurable: true,
      enumerable: true,
      value: checkAddOnly(value[key], `${at}.${key}`),
      writable: true,
    });
  }
  return checked;
}

/**
 * Reads the file at `path`. A missing file reads as `{}` and is not created. Throws
 * `AddOnlyFileUnreadableError`, with `remedy`, for any other file it cannot read as an add-only
 * object. The file's mode is set to 0600 first; a file the Agent cannot set to 0600, such as one
 * another account owns, is refused rather than read, since it holds secrets others could read.
 */
export function readAddOnlyFile(path: string, remedy: string): AddOnlyObject {
  let bytes: Buffer;
  try {
    try {
      chmodSync(path, 0o600);
    } catch (error) {
      if (errorCode(error) === 'EPERM') {
        throw new AddOnlyFileUnreadableError(
          path,
          'it belongs to another account, so the Agent cannot keep it at mode 0600',
          remedy,
        );
      }
      throw error;
    }
    bytes = readFileSync(path);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return {};
    }
    throw new AddOnlyFileUnreadableError(path, String(error), remedy);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new AddOnlyFileUnreadableError(path, 'it is not JSON written as UTF-8', remedy);
  }
  if (typeof parsed !== 'object' || parsed === null || !isPlainObject(parsed)) {
    throw new AddOnlyFileUnreadableError(path, 'it is not a JSON object', remedy);
  }
  try {
    return checkObject(parsed, 'the file');
  } catch (error) {
    const why = error instanceof Error ? error.message.replace(/\.$/u, '') : String(error);
    throw new AddOnlyFileUnreadableError(path, why, remedy);
  }
}

/**
 * Writes `value` to `path` whole with `writeFileDurably`. Throws `TypeError` for a key outside
 * `keyGrammar` or a value JSON cannot carry exactly, writing nothing. A caller changes a file by
 * reading it, changing the keys it owns, and writing the result.
 */
export function writeAddOnlyFile(
  path: string,
  value: AddOnlyObject,
  platform: NodeJS.Platform,
): void {
  const text = canonicalJson(checkAddOnly(value, 'value'));
  writeFileDurably(path, text, platform);
}
