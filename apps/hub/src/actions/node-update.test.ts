import { join } from 'node:path';

import { attemptIdentitySchema, nodeIdentitySchema } from '@handspike/api/identity.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { EX_TEMPFAIL, EX_UNAVAILABLE } from '@loomcli/core';
import { mockProcess } from '@loomcli/testing';
import { beforeEach, expect, test } from 'vite-plus/test';

import Package from '../../package.json' with { type: 'json' };
import { hub } from '../application.js';
import { openDatabase } from '../database/open.js';
import { updateStore } from '../database/updates.js';
import { serveLocallyForTest } from '../local/fixture.js';
import type { BringOutcome, UpdateRunner } from '../update/runner.js';

// `handspike-hub node update`: the operator's ask, which the Hub serving the database runs on its
// update runner. A stand-in runner records the attempts a real one would and ends as the test says.

const nodeA = nodeIdentitySchema.parse('node-a');
const attempt = attemptIdentitySchema.parse('6f1c2a7e-3b4d-4e5f-8a9b-0c1d2e3f4a5b');
let database = '';
let asks: { node: string; cause: string }[] = [];

beforeEach(() => {
  database = join(makeScratchDirectory('hub-node-update'), 'hub.db');
  openDatabase(database).close();
  asks = [];
});

// A runner that records step 1 as unreached and step 2 as `second`, as the steps would, and then
// answers `outcome`.
function runner(
  outcome: BringOutcome,
  second?: 'succeeded' | 'failed',
): Pick<UpdateRunner, 'bring'> {
  return {
    bring: async (node, cause) => {
      asks.push({ cause, node });
      if (second === undefined) {
        return outcome;
      }
      const opened = openDatabase(database);
      try {
        const updates = updateStore(opened);
        const at = new Date().toISOString();
        updates.startStep(node, Package.version, 1, attempt, cause, at);
        updates.endStep(node, 'unreached', 'The Agent did not answer.', undefined, at);
        const two = attemptIdentitySchema.parse('7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d');
        updates.startStep(node, Package.version, 2, two, cause, at);
        updates.endStep(
          node,
          second,
          second === 'failed' ? 'ssh refused.' : 'reinstalled',
          second === 'failed' ? 'operator' : 'current',
          at,
        );
      } finally {
        opened.close();
      }
      return outcome;
    },
  };
}

const update = async () => {
  const mock = mockProcess({ argv: ['node', 'update', 'node-a', '--database', database] });
  return { code: await hub.run({ process: mock }), mock };
};

test('node update asks the serving Hub as an operator and prints the attempts once the steps end', async () => {
  serveLocallyForTest(database, { runner: runner({ kind: 'current', step: 2 }, 'succeeded') });
  const { code, mock } = await update();
  expect(code, mock.stderr.text).toBe(0);
  expect(asks).toEqual([{ cause: 'operator', node: nodeA }]);
  expect(mock.stderr.text).toContain(`node-a is at ${Package.version}, through step 2.`);
  expect(JSON.parse(mock.stdout.text)).toEqual({
    attempts: [
      { attempt, detail: 'The Agent did not answer.', outcome: 'unreached', step: 1 },
      {
        attempt: '7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
        detail: 'reinstalled',
        outcome: 'succeeded',
        step: 2,
      },
    ],
    node: 'node-a',
    state: 'current',
    version: Package.version,
  });
});

test('steps that both fail print the attempts and fail with why', async () => {
  serveLocallyForTest(database, {
    runner: runner({ failures: ['Step 2 failed: ssh refused.'], kind: 'operator' }, 'failed'),
  });
  const { code, mock } = await update();
  expect(code).toBe(EX_UNAVAILABLE);
  expect(mock.stderr.text).toContain(
    `node-a is not at ${Package.version}: Step 2 failed: ssh refused.`,
  );
  expect(JSON.parse(mock.stdout.text)).toMatchObject({ node: 'node-a', state: 'operator' });
});

test('steps that do not start fail with why, and print nothing', async () => {
  serveLocallyForTest(database, { runner: runner({ kind: 'skipped', reason: 'not-paired' }) });
  const { code, mock } = await update();
  expect(code).toBe(EX_TEMPFAIL);
  expect(mock.stderr.text).toContain('node-a is not paired');
  expect(mock.stdout.text).toBe('');
});

test('with no Hub serving the database it fails, saying to start serve', async () => {
  const { code, mock } = await update();
  expect(code).toBe(EX_UNAVAILABLE);
  expect(mock.stderr.text).toContain('handspike-hub serve');
  expect(mock.stdout.text).toBe('');
});

test('a serving Hub of another version refuses it, and it says to restart the Hub’s service', async () => {
  serveLocallyForTest(database, {
    runner: runner({ kind: 'current', step: 1 }),
    version: '0.0.1',
  });
  const { code, mock } = await update();
  expect(code).toBe(EX_UNAVAILABLE);
  expect(mock.stderr.text).toContain("restart the Hub's service");
  expect(asks).toEqual([]);
});

test('node update takes none of the runner’s options, which serve takes', async () => {
  serveLocallyForTest(database, { runner: runner({ kind: 'current', step: 1 }) });
  for (const option of ['--builds', '--update-call-bound', '--reinstall-bound']) {
    const mock = mockProcess({
      argv: ['node', 'update', 'node-a', '--database', database, option, '1'],
    });
    // oxlint-disable-next-line eslint/no-await-in-loop -- one run after another.
    expect(await hub.run({ process: mock })).toBe(2);
  }
  expect(asks).toEqual([]);
});
