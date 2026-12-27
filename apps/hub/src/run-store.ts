import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { run, unstarted } from '@handspike/api/tasks.js';
import type { Run, Unstarted } from '@handspike/api/tasks.js';
import { z } from 'zod';

const saved = z.strictObject({
  entry: z.discriminatedUnion('kind', [run, unstarted]),
  key: z.string(),
});
/** One line holds everything one save changed, so a crash keeps all of it or none. */
const line = z.array(saved);
type Entry = Run | Unstarted;

/** The Hub's life, distinct from one listener's. Nothing may write once another Hub can start. */
export type Lifetime = { closed: boolean };

/** Write and sync. With `length`, first drop what an earlier failed append left after it. */
function write(path: string, flag: string, contents: string, length?: number) {
  const file = openSync(path, flag, 0o600);
  try {
    if (length !== undefined && fstatSync(file).size > length) {
      ftruncateSync(file, length);
    }
    writeFileSync(file, contents);
    fsyncSync(file);
    return fstatSync(file).size;
  } finally {
    closeSync(file);
  }
}

function load(path: string) {
  const entries = new Map<string, Entry>();
  if (!existsSync(path)) {
    return { entries, length: 0 };
  }
  const lines = readFileSync(path, 'utf8').split('\n');
  // Only a crash during the last append can leave text after the final newline.
  lines.pop();
  for (const text of lines) {
    for (const { entry, key } of line.parse(JSON.parse(text))) {
      entries.set(key, entry);
    }
  }
  const tmp = `${path}.${crypto.randomUUID()}`;
  const length = write(
    tmp,
    'wx',
    [...entries].map(([key, entry]) => `${JSON.stringify([{ entry, key }])}\n`).join(''),
  );
  renameSync(tmp, path);
  return { entries, length };
}

/**
 * Append each version of an entry, so saving one result never rewrites the history. The newest
 * version of a key counts, and the first read after a start drops the older ones.
 */
export function runStore(dir: string, lifetime: Lifetime) {
  const recipes = new Map<string, ReturnType<typeof load>>();
  const file = (recipe: string) => join(dir, `runs-${recipe}.jsonl`);
  function open(recipe: string) {
    const loaded = recipes.get(recipe) ?? load(file(recipe));
    recipes.set(recipe, loaded);
    return loaded;
  }
  return {
    entries: (recipe: string): Entry[] => [...open(recipe).entries.values()],
    /** Save entries together. They all count, or a failure keeps none of them. */
    save(recipe: string, changed: [key: string, entry: Entry][]) {
      if (lifetime.closed) {
        throw new Error('Hub stopped');
      }
      const loaded = open(recipe);
      const batch = JSON.stringify(changed.map(([key, entry]) => ({ entry, key })));
      loaded.length = write(file(recipe), 'a', `${batch}\n`, loaded.length);
      for (const [key, entry] of changed) {
        loaded.entries.set(key, structuredClone(entry));
      }
    },
  };
}
export type RunStore = ReturnType<typeof runStore>;
