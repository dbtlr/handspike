import { defineInventory } from '@handspike/api/recipe.js';
import { z } from 'zod';

import { aptChanges } from './apt-changes.js';
import { aptGet } from './apt-get.js';
import { addOffers, indexes, input, local, pkg, readIndexes, readPackages } from './apt-native.js';
import type { Reader } from './apt-native.js';
import { repositories } from './apt-repository.js';
import { aptTasks } from './apt-update.js';

export function aptInventory(reader: Reader) {
  return defineInventory({
    input,
    row: z.union([pkg, indexes]),
    async run(groups) {
      const observedAt = new Date().toISOString();
      const listing = await readPackages(
        reader,
        Object.values(groups).flatMap((group) => group.packages),
      );
      if (!listing) {
        return {
          coverage: 'partial',
          note: 'Cannot read the dpkg package database.',
          observedAt,
          rows: [],
        };
      }
      const { native, packages } = listing;
      const evidence = await readIndexes(reader);
      await addOffers(reader, packages, native, evidence.status === 'present');
      return { coverage: 'complete', observedAt, rows: [...packages, evidence] };
    },
  });
}

export default aptInventory(local);
const node = { ...local, repositories };
export const changes = aptChanges(node, aptGet);
export const tasks = aptTasks(node, aptGet);
