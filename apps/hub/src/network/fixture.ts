import type { Database } from 'bun:sqlite';

import { newRunIdentity } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';

import { nodeReporter } from '../apply/fixture.js';
import { runStore } from '../database/runs.js';

/** An accepted change whose verification failed and whose run has ended. */
export function failedNetworkChange(database: Database, node: NodeIdentity, at: string) {
  const reporter = nodeReporter(database, node, () => at);
  reporter.report();
  const run = newRunIdentity();
  const operation = 'scripts.step:route';
  runStore(database).recordPending(
    node,
    run,
    reporter.log,
    [
      {
        attended: true,
        barrier: true,
        formula: 'scripts.step',
        formulaVersion: 1,
        id: operation,
        inputs: {},
        network: 'agent',
        requires: [],
      },
    ],
    at,
  );
  reporter.report({
    extra: [
      { kind: 'run', payload: { event: 'accepted', operations: [operation], run } },
      { kind: 'operation', payload: { operation, run, status: 'working' } },
      { kind: 'run', payload: { event: 'network', operation, phase: 'changing', run } },
      { kind: 'operation', payload: { detail: 'interrupted', operation, run, status: 'failed' } },
      { kind: 'run', payload: { event: 'ended', run } },
    ],
  });
}
