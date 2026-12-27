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

import { work } from './owed.js';
import type { Work } from './owed.js';

const saved = z.strictObject({
  entry: z.discriminatedUnion('kind', [run, unstarted]),
  key: z.string(),
  /** Present while a run entry is owed. */
  work: work.optional(),
});
/** One line holds everything one save changed, so a crash keeps all of it or none. */
const line = z.array(saved);
type Entry = Run | Unstarted;
type Row = z.infer<typeof saved>;
export type OwedRun = { entry: Run; key: string; work: Work };
export type RunChange = [key: string, entry: Entry, work?: Work];

const isOwed = (row: Row): row is OwedRun => row.entry.kind === 'run' && row.work !== undefined;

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
  const rows = new Map<string, Row>();
  if (!existsSync(path)) {
    return { length: 0, rows };
  }
  const lines = readFileSync(path, 'utf8').split('\n');
  // Only a crash during the last append can leave text after the final newline.
  lines.pop();
  for (const text of lines) {
    for (const row of line.parse(JSON.parse(text))) {
      rows.set(row.key, row);
    }
  }
  const tmp = `${path}.${crypto.randomUUID()}`;
  const length = write(
    tmp,
    'wx',
    [...rows.values()].map((row) => `${JSON.stringify([row])}\n`).join(''),
  );
  renameSync(tmp, path);
  return { length, rows };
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
    entries: (recipe: string): Entry[] => Array.from(open(recipe).rows.values(), (r) => r.entry),
    /** The entry with this key while it is owed. */
    findOwed(recipe: string, key: string): OwedRun | undefined {
      const row = open(recipe).rows.get(key);
      return row && isOwed(row) ? row : undefined;
    },
    get: (recipe: string, key: string) => open(recipe).rows.get(key)?.entry,
    owed: (recipe: string): OwedRun[] => [...open(recipe).rows.values()].filter(isOwed),
    /** Save entries together. They all count, or a failure keeps none of them. */
    save(recipe: string, changed: RunChange[]) {
      if (lifetime.closed) {
        throw new Error('Hub stopped');
      }
      const loaded = open(recipe);
      const batch = JSON.stringify(
        changed.map(([key, entry, owed]) => ({ entry, key, work: owed })),
      );
      loaded.length = write(file(recipe), 'a', `${batch}\n`, loaded.length);
      for (const [key, entry, owed] of changed) {
        loaded.rows.set(key, structuredClone({ entry, key, work: owed }));
      }
    },
  };
}
export type RunStore = ReturnType<typeof runStore>;
