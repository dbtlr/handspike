import { join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { loadProcedure } from '@handspike/engine/fleet/procedures.js';
import { loadFleet } from '@handspike/engine/fleet/repo.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { openDatabase } from '../database/open.js';
import { composeDowns } from './downs.js';
import { procedureCheckout, readyNode } from './fixture.js';
import { downOperations } from './operations.js';

// The downs that take back what an attempt left in place: docs/procedures.md, "Roll back".

const nodeA = nodeIdentitySchema.parse('node-a');
const nodeB = nodeIdentitySchema.parse('node-b');

const procedure = `inputs: [version]
stages:
  - name: server
    on: {node: node-a}
    steps:
      - {name: root, outputs: [path], check: find root, apply: x}
      - {name: other, outputs: [path], check: find other, apply: x}
      - {name: folder, inputs: {ROOT: {step: root, output: path}}, outputs: [path], check: find folder, apply: x}
      - {name: install, inputs: {VERSION: "\${version}", FOLDER: {step: folder, output: path}}, apply: install, down: uninstall}
      - {name: route, inputs: {PORT: "\${port}"}, changesNetwork: true, apply: route, down: unroute}
      - {name: skipped, inputs: {VERSION: "\${version}"}, apply: x, down: undo}
  - {name: clients, on: {tag: client}, steps: [{name: go, apply: go, down: ungo}]}
`;

test('the downs of an attempt run stage by stage in reverse, one operation for each, with the reads each needs', async () => {
  const database = openDatabase(join(makeScratchDirectory('hub-downs'), 'hub.db'));
  onTestFinished(() => database.close());
  readyNode(database, nodeA);
  const checkout = procedureCheckout({
    'fleet/procedures/update.yaml': procedure,
    'layers/host-node-b/variables.yaml': 'port: 9090\n',
  });
  const on = (node: typeof nodeA, stage: string, step: string) => ({ node, stage, step });
  const { left, stages } = await composeDowns(
    {
      checkout,
      fleet: await loadFleet(checkout),
      inputs: new Map([['version', '2.4.0']]),
      procedure: await loadProcedure(checkout, 'update'),
    },
    [
      on(nodeA, 'server', 'install'),
      on(nodeA, 'server', 'route'),
      // The stage no longer selects this Node, which still holds the work.
      on(nodeB, 'server', 'route'),
      on(nodeB, 'clients', 'go'),
    ],
  );
  expect(left).toEqual([]);
  expect(stages.map(({ name, nodes }) => [name, nodes.map(({ node }) => node)])).toEqual([
    ['clients', ['node-b']],
    ['server', ['node-a', 'node-b']],
  ]);
  const [onA, onB] = stages[1]!.nodes;
  expect(onB?.downs[0]?.inputs.inputs).toEqual({ PORT: '9090' });
  const operations = downOperations(
    database,
    nodeA,
    onA!.downs.map(({ inputs }) => inputs),
  );
  expect(operations).toMatchObject([
    {
      attended: true,
      barrier: true,
      formula: 'procedures.down',
      formulaVersion: 1,
      id: 'procedures.down:update.server.route',
      inputs: { down: 'unroute', inputs: { PORT: '8080' }, reads: [] },
      network: 'agent',
      requires: [],
    },
    {
      attended: false,
      barrier: false,
      id: 'procedures.down:update.server.install',
      inputs: {
        down: 'uninstall',
        inputs: { VERSION: '2.4.0' },
        reads: [{ name: 'root' }, { name: 'folder' }],
      },
      requires: ['procedures.down:update.server.route'],
    },
  ]);
});
