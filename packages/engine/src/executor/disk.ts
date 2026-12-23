import type { Stats } from 'node:fs';
import { realpath } from 'node:fs/promises';

export const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

/**
 * Runs `read`, turning "nothing is there" into null and rethrowing every other error. A file where
 * the path needs a folder (`ENOTDIR`) means nothing is at the path, too.
 */
export async function orNull<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (codeOf(error) === 'ENOENT' || codeOf(error) === 'ENOTDIR') {
      return null;
    }
    throw error;
  }
}

/** Whether both are one entry on disk, as two hard links to a file are. */
export const sameEntry = (a: Stats, b: Stats): boolean => a.dev === b.dev && a.ino === b.ino;

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The name as a string, or null when its bytes are not valid UTF-8 and so no string holds it. */
export function utf8Name(bytes: Buffer): string | null {
  try {
    const name = strictUtf8.decode(bytes);
    return Buffer.from(name, 'utf8').equals(bytes) ? name : null;
  } catch {
    return null;
  }
}

/**
 * The real path of `path`. One that is not valid UTF-8 rejects: a string made from it would have
 * the replacement character where the bytes were, and could name another entry.
 */
export async function realText(path: string): Promise<string> {
  const text = utf8Name(await realpath(path, { encoding: 'buffer' }));
  if (text === null) {
    throw new Error(`EINVAL: the real path of ${JSON.stringify(path)} is not valid UTF-8`);
  }
  return text;
}
