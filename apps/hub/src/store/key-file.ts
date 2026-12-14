import { chmodSync, readFileSync } from 'node:fs';

import { writeFileDurably } from '@handspike/service/durable.js';
import { EX_CONFIG, FatalError, escapeControlCharacters } from '@loomcli/core';
import { z } from 'zod';

import type { StoreKey } from './seal.js';

// The store key file (ADR-0052): the one place the Hub's store key is kept, beside the database
// and never in it. It is JSON that grows only by adding fields, so a reader ignores a field it does
// not know and a writer keeps it. A recovery key is a copy of this file.

/** The format this version writes. A file at a later format is refused, never guessed at. */
const format = 1;

const keyBytes = 32;

const keyFileSchema = z.looseObject({
  format: z.literal(format),
  key: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  key_id: z.string().regex(/^[A-Za-z0-9_-]{22}$/u),
});

/** A key file as read: the key, and the fields a later version added, for the next write to keep. */
export type ReadKeyFile = StoreKey & {
  readonly rest: Readonly<Record<string, unknown>>;
};

/** Which key file a read is of: the Hub's own, beside its database, or an operator's copy. */
export type KeyFileKind = 'store-key' | 'recovery-key';

/**
 * A store key file, or a recovery key, is there and cannot be read as one. The message names the file and why, and
 * never any of its text, which may be the key.
 */
export class StoreKeyUnreadableError extends FatalError {
  static override readonly code = 'store-key-unreadable';
  static override readonly exitCode = EX_CONFIG;

  constructor(path: string, why: string, kind: KeyFileKind = 'store-key') {
    super(
      kind === 'store-key'
        ? `The store key file ${escapeControlCharacters(path)} cannot be read: ${why}. Move it away and restore the recovery key with handspike-hub store restore-key.`
        : `The recovery key ${escapeControlCharacters(path)} cannot be read: ${why}. Name the recovery key that handspike-hub store export-key wrote after the last rotation.`,
    );
    this.name = 'StoreKeyUnreadableError';
  }
}

const errorCode = (error: unknown): unknown =>
  error instanceof Error && 'code' in error ? error.code : undefined;

/** Where the store key of the database at `databasePath` is kept. */
export const storeKeyPath = (databasePath: string): string => `${databasePath}.store-key`;

/**
 * The key in the file at `path`, or `undefined` when no file is there. The Hub's own key file has
 * its mode set to 0600 first, and is refused when its mode cannot be set, since it holds a key
 * others could read. A recovery key is the operator's file, on a volume of the operator's choice,
 * which may be read-only: it is read as it is, and its mode is left alone. Throws
 * `StoreKeyUnreadableError` for a file that is not a key file of this format.
 */
export function readKeyFile(
  path: string,
  kind: KeyFileKind = 'store-key',
): ReadKeyFile | undefined {
  let text: string;
  let modeSet = kind === 'recovery-key';
  try {
    if (kind === 'store-key') {
      chmodSync(path, 0o600);
      modeSet = true;
    }
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return undefined;
    }
    throw new StoreKeyUnreadableError(
      path,
      modeSet
        ? `reading it failed (${String(errorCode(error))})`
        : 'its mode cannot be set to 0600',
      kind,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // The parser's message quotes the text, which may hold the key.
    throw new StoreKeyUnreadableError(path, 'it is not JSON', kind);
  }
  const read = keyFileSchema.safeParse(parsed);
  if (!read.success) {
    throw new StoreKeyUnreadableError(
      path,
      'it is not a store key file of the format this version reads',
      kind,
    );
  }
  const { format: _format, key, key_id: id, ...rest } = read.data;
  const bytes = Buffer.from(key, 'base64url');
  if (bytes.length !== keyBytes) {
    throw new StoreKeyUnreadableError(path, 'its key is not 32 bytes', kind);
  }
  return { id, key: bytes, rest };
}

/**
 * Writes `key` to `path` whole and durably, with mode 0600, keeping the fields of `rest` that a
 * later version added. The caller holds the database's write lock, so no other Hub process writes
 * the file at the same moment.
 */
export function writeKeyFile(
  path: string,
  key: StoreKey,
  platform: NodeJS.Platform,
  rest: Readonly<Record<string, unknown>> = {},
): void {
  const text = JSON.stringify({
    ...rest,
    format,
    key: Buffer.from(key.key).toString('base64url'),
    key_id: key.id,
  });
  writeFileDurably(path, `${text}\n`, platform);
}
