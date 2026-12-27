import { defineInventory } from '@handspike/api/recipe.js';
import { z } from 'zod';

import { brewChanges } from './manage.js';
import { readBrew } from './native.js';
import { brewTasks } from './update.js';

const names = z.array(z.string().min(1));
export default defineInventory({
  input: z.strictObject({
    casks: names.optional(),
    formulae: names.optional(),
    taps: names.optional(),
  }),
  row: z.strictObject({
    candidate: z.string().optional(),
    installed: z.boolean(),
    key: z.string().min(1),
    kind: z.enum(['formula', 'cask', 'tap']),
    name: z.string(),
    observedAt: z.iso.datetime(),
    offer: z.enum(['available', 'current', 'unknown', 'not-applicable']),
    offerCheckedAt: z.iso.datetime().optional(),
    pinned: z.string().optional(),
    reason: z.string().optional(),
    selected: z.boolean(),
    versions: names,
  }),
  async run(groups) {
    return readBrew(Object.values(groups));
  },
  view: {
    columns: { candidate: 'Candidate', kind: 'Kind', offer: 'Availability', versions: 'Installed' },
    details: { pinned: 'Pinned at', reason: 'Reason' },
    id: 'key',
    title: 'name',
  },
});

export const changes = brewChanges();
export const tasks = brewTasks();
