import { join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { nodeCredentials } from '../database/credentials.js';
import { openDatabase } from '../database/open.js';
import { nodeStateStore } from '../database/stores.js';
import { at, nodeReporter, writeCheckout } from './fixture.js';
import { sourceOutcomes } from './observations.js';
import { planNode } from './plan.js';

test('a failed script observation blocks planning until recovery, while older reports still plan files', async () => {
  const database = openDatabase(join(makeScratchDirectory('script-observations'), 'hub.db'));
  onTestFinished(() => database.close());
  const node = nodeIdentitySchema.parse('node-a');
  nodeCredentials(database).pair(node, at(0));
  const reporter = nodeReporter(database, node);
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
    'layers/base/files/file': 'value',
  });
  const plan = () => planNode({ checkout, database, now: () => at(10) }, node, 'operator');
  reporter.report();
  expect(await plan()).toMatchObject({
    kind: 'planned',
    plan: { run: [{ operation: { formula: 'files.file' } }] },
  });
  reporter.report({
    observed: { scripts: { provider: 'scripts', status: 'failed', summary: 'unreadable' } },
  });
  expect(await plan()).toEqual({
    kind: 'refused',
    refusal: { kind: 'capture-failed', providers: ['scripts'] },
  });
  expect(sourceOutcomes(nodeStateStore(database).get(node)!.state)).toContainEqual({
    outcome: 'failed',
    provider: 'scripts',
  });
  reporter.report({
    observed: {
      scripts: { data: { steps: [] }, provider: 'scripts', status: 'captured', summary: '' },
    },
  });
  expect(await plan()).toMatchObject({
    kind: 'planned',
    plan: { run: [{ operation: { formula: 'files.file' } }] },
  });
});
