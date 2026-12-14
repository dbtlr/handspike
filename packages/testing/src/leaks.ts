import type { Database } from 'bun:sqlite';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

// Test support for proving that a secret stays out of what a program keeps: the bytes of every
// file under a folder are searched for the value, raw and in the encodings a program might write
// it in, so a test fails wherever the value came to rest, whichever module put it there.

/** What a scan read, and the files that hold the value, each relative to the folder scanned. */
export type Scan = {
  readonly scanned: readonly string[];
  readonly holding: readonly string[];
};

/**
 * The forms of `value` a scan looks for: its UTF-8 bytes, its JSON string form without the
 * quotes, and its URL-encoded forms. A value of plain words is the same in most of them.
 */
export function valueForms(value: string): readonly string[] {
  return [
    ...new Set([
      value,
      JSON.stringify(value).slice(1, -1),
      encodeURIComponent(value),
      encodeURIComponent(value).replaceAll('%20', '+'),
    ]),
  ];
}

/**
 * Reads every file under `folder`, at any depth, and names those whose bytes hold `value` in one
 * of its forms. A folder that does not exist scans nothing.
 */
export function scanFolder(folder: string, value: string): Scan {
  const forms = valueForms(value).map((form) => Buffer.from(form, 'utf8'));
  const scanned: string[] = [];
  const holding: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(folder, { recursive: true }).map(String);
  } catch {
    return { holding, scanned };
  }
  for (const entry of entries.toSorted()) {
    let bytes: Buffer;
    try {
      // Only regular files: reading a pipe, such as the askpass program's, would wait for a writer.
      if (!lstatSync(join(folder, entry)).isFile()) {
        continue;
      }
      bytes = readFileSync(join(folder, entry));
    } catch {
      // A file removed since the listing: nothing to read.
      continue;
    }
    const name = relative(folder, join(folder, entry));
    scanned.push(name);
    if (forms.some((form) => bytes.includes(form))) {
      holding.push(name);
    }
  }
  return { holding, scanned };
}

/** Whether any of `texts`, such as a program's output, holds `value` in one of its forms. */
export function textsHolding(texts: readonly string[], value: string): readonly string[] {
  const forms = valueForms(value);
  return texts.filter((text) => forms.some((form) => text.includes(form)));
}

/**
 * Copies the open `database` to `path` with `VACUUM INTO`, as a migration backup is made, so a
 * scan can read what such a backup would keep.
 */
export function backUpDatabase(database: Database, path: string): void {
  database.run('VACUUM INTO ?', [path]);
}
