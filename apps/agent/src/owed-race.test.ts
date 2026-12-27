import { readFileSync, writeFileSync } from 'node:fs';
import type fs from 'node:fs/promises';
import { join } from 'node:path';

import type { Run } from '@handspike/api/tasks.js';
import { expect, test, vi } from 'vite-plus/test';

import { taskSetup } from './loopback.fixture.js';

// Lets a test edit fleet.json right after the Hub has read it.
const hook = vi.hoisted(() => ({ afterRead: () => {} }));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof fs>();
  const readFile = async (path: string, encoding: BufferEncoding) => {
    const text = await real.readFile(path, encoding);
    if (path.endsWith('fleet.json')) {
      hook.afterRead();
    }
    return text;
  };
  return { ...real, default: { ...real, readFile }, readFile };
});

test('a waiting run never takes the Nodes read before an edit that made its recipe invalid', async () => {
  const w = await taskSetup();
  w.schedule({ often: { every: '30m', run: { task: 'act' } } });
  await w.checkAt('2027-01-10T12:05:00Z');
  const { sample } = w.config.recipes;
  const file = join(w.fleet, 'fleet.json');
  let reads = 0;
  hook.afterRead = () => {
    reads++;
    // The first read is the check that finds the due time. The second gives the run its Nodes.
    if (reads === 2) {
      const config = JSON.parse(readFileSync(file, 'utf8'));
      const recipes = { sample: { ...sample, on: { nodes: ['gone'] } } };
      writeFileSync(file, JSON.stringify({ ...config, recipes }));
    }
  };
  await w.checkAt('2027-01-10T12:30:01Z');
  await expect.poll(() => reads).toBeGreaterThan(2);
  await Bun.sleep(300);
  hook.afterRead = () => {};
  expect(await w.entries()).toEqual([]);
  // The repaired recipe targets another Node.
  Object.assign(w.config.nodes, {
    'node-b': { account: w.account, os: w.host.platform, tags: [] },
  });
  Object.assign(sample, { on: { nodes: ['node-b'] } });
  w.save();
  await w.checkAt('2027-01-10T12:31:00Z');
  await expect.poll(async () => (await w.entries()).length).toBe(1);
  expect((await w.entries()) as Run[]).toMatchObject([{ node: 'node-b', outcome: 'owed' }]);
});
