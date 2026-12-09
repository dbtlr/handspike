import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { readJson } from '../capture/files.js';
import { scriptedExecutor } from '../executor/scripted.js';
import { readCapture, writeCapture } from './store.js';

const meta = (capturedAt: string) => ({ host: 'box', capturedAt, handspikeVersion: '0' });

test('a capture of some providers keeps the others the last capture recorded', async () => {
  const repo = makeScratchDirectory('state');
  await writeCapture(repo, meta('t1'), [
    { provider: 'shell', status: 'captured', summary: 'a', data: { n: 1 } },
    { provider: 'git', status: 'captured', summary: 'b', data: { n: 2 } },
  ]);
  await writeCapture(repo, meta('t2'), [
    { provider: 'git', status: 'captured', summary: 'c', data: { n: 3 } },
  ]);
  const { capturedAt, outcomes } = await readCapture(repo, 'box');
  expect(capturedAt).toBe('t2');
  expect([...outcomes.keys()].toSorted()).toEqual(['git', 'shell']);
  expect(outcomes.get('git')).toMatchObject({ summary: 'c' });
});

test('an empty JSON file reads as absent', async () => {
  const dir = makeScratchDirectory('json');
  writeFileSync(join(dir, 'mcp_config.json'), '');
  expect(await readJson(scriptedExecutor(dir), '~/mcp_config.json')).toBeUndefined();
});
