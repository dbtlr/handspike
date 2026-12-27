import { closeSync, fsyncSync, openSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Replaces a file in a private directory as a whole, readable only by its owner. When it returns,
 * the new contents survive a crash, so a caller can act on what it just recorded.
 */
export function savePrivate(directory: string, name: string, contents: string): void {
  const path = join(directory, name);
  const temporary = `${path}.${crypto.randomUUID()}`;
  const file = openSync(temporary, 'wx', 0o600);
  try {
    writeFileSync(file, contents);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  renameSync(temporary, path);
  const parent = openSync(directory, 'r');
  try {
    fsyncSync(parent);
  } finally {
    closeSync(parent);
  }
}
