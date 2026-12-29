import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { attempt, managed, preview } from '@handspike/api/changes.js';
import { nodeName } from '@handspike/api/connection.js';
import { authority } from '@handspike/api/inventory.js';
import { savePrivate } from '@handspike/service/private-file.js';
import { z } from 'zod';

import { work } from './owed.js';
import type { Lifetime } from './run-store.js';

const owner = z.strictObject({ authority, items: managed });
const journal = z.strictObject({
  entries: z.array(z.discriminatedUnion('kind', [preview, attempt])),
  /** The code that last answered a plan with a demand for exact review. */
  exact: z.string().optional(),
  owners: z.record(nodeName, owner),
  /** By plan ID, for each attempt that is still owed. */
  work: z.record(z.uuid(), work),
});
const file = (recipe: string) => `changes-${recipe}.json`;
export type Journal = z.infer<typeof journal>;

/** The record of a Node, whose name can be one that every object has. */
export const ownerOf = ({ owners }: Journal, node: string) =>
  Object.hasOwn(owners, node) ? owners[node] : undefined;

/**
 * Plans, attempts and the verified state of managed items, per recipe. Nodes run side by side and
 * share it, so a change is one synchronous step that is on disk before anyone can read it.
 */
export function journalStore(dir: string, lifetime: Lifetime) {
  const open = new Map<string, Journal>();
  function read(recipe: string): Journal {
    const path = join(dir, file(recipe));
    const loaded =
      open.get(recipe) ??
      (existsSync(path)
        ? journal.parse(JSON.parse(readFileSync(path, 'utf8')))
        : { entries: [], owners: {}, work: {} });
    open.set(recipe, loaded);
    return loaded;
  }
  return {
    read,
    /** Apply `change` to a copy and save it. When either fails, nothing has changed. */
    update<T>(recipe: string, change: (draft: Journal) => T): T {
      if (lifetime.closed) {
        throw new Error('Hub stopped');
      }
      const draft = structuredClone(read(recipe));
      const result = change(draft);
      // A consumed ID must survive a crash before its command can reach the Node.
      savePrivate(dir, file(recipe), JSON.stringify(draft));
      open.set(recipe, draft);
      return result;
    },
  };
}
export type JournalStore = ReturnType<typeof journalStore>;
