import { join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { nodeCredentials } from '../database/credentials.js';
import { openDatabase } from '../database/open.js';
import { at, nodeACheckout, nodeReporter, writeCheckout } from './fixture.js';
import { planNode } from './plan.js';

test('an older files-only report still plans files and cannot stand in for a current keys capture', async () => {
  const database = openDatabase(join(makeScratchDirectory('key-history'), 'hub.db'));
  const node = nodeIdentitySchema.parse('node-a');
  try {
    nodeCredentials(database).pair(node, at(0));
    nodeReporter(database, node).report();
    database.query('UPDATE node_state SET state = ? WHERE node = ?').run(
      JSON.stringify({
        files: { data: { files: [] }, provider: 'files', status: 'captured', summary: '' },
      }),
      node,
    );
    const plan = (checkout: string) =>
      planNode({ checkout, database, now: () => at(1) }, node, 'operator');
    expect(await plan(nodeACheckout({ profile: 'hello' }))).toMatchObject({
      kind: 'planned',
      plan: { run: [{ operation: { formula: 'files.file' } }] },
    });
    const checkout = writeCheckout({
      'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian',
      'layers/base/keys.yaml':
        'theme: {path: ~/settings, format: toml, key: [theme], hold: enforce, value: dark}',
    });
    expect(await plan(checkout)).toMatchObject({
      kind: 'refused',
      refusal: { kind: 'state-incomplete', missing: ['keys'] },
    });
  } finally {
    database.close();
  }
});
