import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { hostSchema } from '../fleet/schema.js';
import { scriptDigest } from '../formulas/scripts.js';
import { compose } from '../layers/compose.js';
import { planRun } from './run.js';
import { scriptsPlanner } from './scripts.js';
import type { Observations } from './types.js';

async function planned(steps: Record<string, object>, observations: Observations = new Map()) {
  const repo = makeScratchDirectory('script-plan');
  mkdirSync(join(repo, 'layers', 'base'), { recursive: true });
  writeFileSync(join(repo, 'layers', 'base', 'scripts.yaml'), JSON.stringify(steps));
  const composed = await compose(repo, hostSchema.parse({ name: 'node-a', os: 'debian' }));
  const changes = await scriptsPlanner.plan(composed, observations, '/home/user');
  return { changes, run: planRun(changes) };
}

const step = (
  state: 'present' | 'absent',
  producer?: string,
  outputs: string[] = ['path'],
): object => ({
  state,
  outputs,
  check: 'exit 1',
  apply: 'exit 0',
  down: 'exit 0',
  ...(producer === undefined ? {} : { inputs: { SOURCE: { step: producer, output: 'path' } } }),
});

const requirements = (run: Awaited<ReturnType<typeof planned>>['run']) =>
  run.map((op) => [op.id, op.requires]);

test('an absent consumer of an absent producer reads the producer, runs its down, then the producer’s', async () => {
  const { changes, run } = await planned({
    folder: step('absent'),
    record: step('absent', 'folder', []),
  });
  expect(changes.map(({ action, item, detail }) => [action, item, detail])).toEqual([
    ['remove', 'folder', 'read the outputs of folder for the downs of its consumers'],
    ['remove', 'record', expect.stringContaining('check record and run down')],
    ['remove', 'folder', expect.stringContaining('check folder and run down')],
  ]);
  expect(changes[0]).toMatchObject({ provider: 'scripts', recheckOnly: 'input' });
  expect(requirements(run)).toEqual([
    ['scripts.outputs:folder', []],
    ['scripts.step:record', ['scripts.outputs:folder']],
    ['scripts.step:folder', ['scripts.step:record']],
  ]);
});

test('in a chain of absent steps the reads come first, then the downs from the last consumer back', async () => {
  const { run } = await planned({
    a: step('absent'),
    b: step('absent', 'a'),
    c: step('absent', 'b'),
  });
  expect(requirements(run)).toEqual([
    ['scripts.outputs:a', []],
    ['scripts.outputs:b', ['scripts.outputs:a']],
    ['scripts.step:c', ['scripts.outputs:b']],
    ['scripts.step:b', ['scripts.outputs:a', 'scripts.step:c']],
    ['scripts.step:a', ['scripts.step:b']],
  ]);
});

test('an absent consumer of a present producer requires the producer itself and gets no read', async () => {
  const { run } = await planned({ folder: step('present'), record: step('absent', 'folder', []) });
  expect(requirements(run)).toEqual([
    ['scripts.step:folder', []],
    ['scripts.step:record', ['scripts.step:folder']],
  ]);
});

test('the read of an absent step requires what supplies its own present producer', async () => {
  const { run } = await planned({
    root: step('present'),
    folder: step('absent', 'root'),
    record: step('absent', 'folder', []),
  });
  expect(requirements(run)).toEqual([
    ['scripts.step:root', []],
    ['scripts.outputs:folder', ['scripts.step:root']],
    ['scripts.step:record', ['scripts.outputs:folder']],
    ['scripts.step:folder', ['scripts.step:root', 'scripts.step:record']],
  ]);
});

test('an absent step without absent consumers gets no read', async () => {
  const { run } = await planned({ folder: step('absent') });
  expect(requirements(run)).toEqual([['scripts.step:folder', []]]);
});

test('a needed absent consumer brings the read of its producer and what the read needs', async () => {
  const steps = {
    root: step('present'),
    folder: step('absent', 'root'),
    record: step('absent', 'folder', []),
  };
  const repo = makeScratchDirectory('script-plan');
  mkdirSync(join(repo, 'layers', 'base'), { recursive: true });
  writeFileSync(join(repo, 'layers', 'base', 'scripts.yaml'), JSON.stringify(steps));
  const composed = await compose(repo, hostSchema.parse({ name: 'node-a', os: 'debian' }));
  const digest = (name: string) => {
    const { needsFacts: _facts, ...declared } = composed.scripts.get(name)!;
    return scriptDigest(declared);
  };
  // The finishing run verified the producer's absence and settled its present producer; only the
  // consumer is left to remove.
  const observations: Observations = new Map([
    [
      'scripts',
      {
        provider: 'scripts',
        status: 'captured',
        summary: '',
        data: {
          steps: [
            { thing: 'scripts.step:root', digest: digest('root'), status: 'settled' },
            {
              thing: 'scripts.step:folder',
              digest: digest('folder'),
              status: 'settled',
              verifiedIn: 'run-1',
            },
          ],
        },
      },
    ],
  ]);
  const changes = await scriptsPlanner.plan(composed, observations, '/home/user', 'run-1');
  expect(changes.map((change) => [change.op?.id, change.recheckOnly])).toEqual([
    ['scripts.step:root', 'input'],
    ['scripts.outputs:folder', 'input'],
    ['scripts.step:record', undefined],
    ['scripts.step:folder', 'proof'],
  ]);
  expect(() => planRun(changes)).not.toThrow();
});
