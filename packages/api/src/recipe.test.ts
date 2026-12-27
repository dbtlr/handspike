import { expect, test } from 'vite-plus/test';
import { z } from 'zod';

import { defineInventory } from './recipe.js';

test('an external reader gets checked groups and publishes only validated public fields', async () => {
  let calls = 0;
  const read = defineInventory({
    input: z.strictObject({ name: z.string() }),
    row: z.object({ key: z.string(), label: z.string() }),
    async run(groups) {
      calls++;
      return {
        coverage: 'complete',
        observedAt: '2026-01-01T00:00:00Z',
        rows: Object.values(groups).map((g) => ({ extra: 'private', key: g.name, label: g.name })),
      };
    },
    view: { columns: { label: 'Display' }, id: 'key', title: 'label' },
  });
  await expect(read({ common: { name: 42 } })).rejects.toThrow();
  expect(calls).toBe(0);
  expect(await read({ common: { name: 'example' } })).toMatchObject({
    rows: [{ key: 'example', label: 'example' }],
    view: { columns: { label: 'Display' } },
  });
  expect(JSON.stringify(await read({ common: { name: 'example' } }))).not.toContain('private');
  await expect(read({ a: { name: 'dup' }, b: { name: 'dup' } })).rejects.toThrow();
  await expect(read({ a: { name: '' } })).rejects.toThrow();
});

test('an unset optional field is omitted from the public JSON row', async () => {
  const read = defineInventory({
    input: z.string(),
    row: z.strictObject({ key: z.string(), version: z.string().optional() }),
    async run() {
      return {
        coverage: 'complete',
        observedAt: '2026-01-01T00:00:00Z',
        rows: [{ key: 'a', version: undefined }],
      };
    },
  });
  expect((await read({})).rows).toStrictEqual([{ key: 'a' }]);
});
