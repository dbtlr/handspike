import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { run, unstarted } from '@handspike/api/tasks.js';
import type { Run, Unstarted } from '@handspike/api/tasks.js';
import { z } from 'zod';

const line = z.strictObject({
  entry: z.discriminatedUnion('kind', [run, unstarted]),
  key: z.string(),
});
type Entry = Run | Unstarted;

/** The Hub's life, distinct from one listener's. Nothing may write once another Hub can start. */
export type Lifetime = { closed: boolean };

function write(path: string, flag: string, contents: string) {
  const file = openSync(path, flag, 0o600);
  try {
    writeFileSync(file, contents);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

function load(path: string) {
  const entries = new Map<string, Entry>();
  if (!existsSync(path)) {
    return entries;
  }
  const lines = readFileSync(path, 'utf8').split('\n');
  // Only a crash during the last append can leave text after the final newline.
  lines.pop();
  for (const text of lines) {
    const { entry, key } = line.parse(JSON.parse(text));
    entries.set(key, entry);
  }
  const tmp = `${path}.${crypto.randomUUID()}`;
  write(
    tmp,
    'wx',
    [...entries].map(([key, entry]) => `${JSON.stringify({ entry, key })}\n`).join(''),
  );
  renameSync(tmp, path);
  return entries;
}

/**
 * Append each version of an entry, so saving one result never rewrites the history. The newest
 * version of a key counts, and the first read after a start drops the older ones.
 */
export function runStore(dir: string, lifetime: Lifetime) {
  const recipes = new Map<string, Map<string, Entry>>();
  const file = (recipe: string) => join(dir, `runs-${recipe}.jsonl`);
  function open(recipe: string) {
    const entries = recipes.get(recipe) ?? load(file(recipe));
    recipes.set(recipe, entries);
    return entries;
  }
  return {
    entries: (recipe: string): Entry[] => [...open(recipe).values()],
    get: (recipe: string, key: string) => open(recipe).get(key),
    save(recipe: string, key: string, entry: Entry) {
      if (lifetime.closed) {
        throw new Error('Hub stopped');
      }
      const entries = open(recipe);
      write(file(recipe), 'a', `${JSON.stringify({ entry, key })}\n`);
      entries.set(key, structuredClone(entry));
    },
  };
}
export type RunStore = ReturnType<typeof runStore>;
