import { expect, test } from 'bun:test';
/// <reference types="bun" />
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readJson } from '../capture/files.js';
import { readCapture, writeCapture } from './store.js';

const meta = (capturedAt: string) => ({ host: 'box', capturedAt, handspikeVersion: '0' });

test('a capture of some providers keeps the others the last capture recorded', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'handspike-state-'));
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
  const path = join(mkdtempSync(join(tmpdir(), 'handspike-json-')), 'mcp_config.json');
  writeFileSync(path, '');
  expect(await readJson(path)).toBeUndefined();
});
