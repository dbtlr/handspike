import type { Database } from 'bun:sqlite';

import { credentialHash } from '@handspike/api/credential.js';
import { newRunIdentity } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import type { Inventory } from '@handspike/engine/inventory/schema.js';

import { at, nodeReporter, writeCheckout } from '../apply/fixture.js';
import type { NodeReport } from '../apply/fixture.js';
import { agentConnections } from '../database/agent-connections.js';
import { inventoryRecorder } from '../database/inventory.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { newProcedureRunIdentity, procedureStore } from '../database/procedures.js';
import { runStore } from '../database/runs.js';

// Fixtures the tests of procedures share: a fleet of two Nodes with one procedure over both, and a
// Node that is Ready with an Agent that can run a procedure's steps.

export const twoNodes = {
  'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ntags: [server]\n',
  'fleet/hosts/node-b.yaml': 'name: node-b\nos: debian\ntags: [client]\n',
};

/** Two stages: `server` on node-a, with a checked step and an action, then `clients` by tag. */
export const updateProcedure = `inputs: [version]
stages:
  - name: server
    on: {node: node-a}
    steps:
      - name: install
        inputs: {VERSION: "\${version}"}
        check: test -f installed || exit 1
        apply: touch installed
      - {name: migrate, apply: migrate}
  - name: clients
    on: {tag: client}
    steps:
      - {name: install, inputs: {VERSION: "\${version}", PORT: "\${port}"}, apply: install}
`;

/** A checkout of `twoNodes` with `update` as its procedure, and `files` over them. */
export const procedureCheckout = (files: Readonly<Record<string, string>> = {}) =>
  writeCheckout({
    ...twoNodes,
    'fleet/procedures/update.yaml': updateProcedure,
    'layers/base/variables.yaml': 'port: 8080\n',
    ...files,
  });

export const procedureFormulas = [
  { name: 'procedures.down', version: 1 },
  { name: 'procedures.step', version: 2 },
];

/** Opens an Agent connection for `node` that answered the Hub's probe, and gives what closes it. */
export function connect(database: Database, node: NodeIdentity) {
  const connection = crypto.randomUUID();
  const connections = agentConnections(database);
  connections.opened(connection, node, at(1));
  connections.ready(connection, at(1));
  return () => connections.closed(connection, at(2));
}

/** Pairs `node`, reports for it and connects it, so it is Ready and can run a procedure's steps. */
export function readyNode(
  database: Database,
  node: NodeIdentity,
  {
    formulas = procedureFormulas,
    now,
    version = '0.4.0',
  }: {
    readonly formulas?: readonly { name: string; version: number }[];
    readonly now?: () => string;
    readonly version?: string;
  } = {},
) {
  const pairing = pairForTest(database, node, at(0));
  const reporter = nodeReporter(database, node, now);
  const report = (shape: NodeReport = {}) => reporter.report({ formulas, version, ...shape });
  report();
  let disconnect = connect(database, node);
  return {
    /** Records what the Agent found of the Node's sudo rules. */
    answerSudo: (
      sudo: Pick<Inventory, 'fullPasswordlessSudo' | 'passwordlessSudo'>,
      sequence = 1,
    ) =>
      inventoryRecorder(database, () => at(1))(credentialHash(pairing.agentCredential), {
        inventory: { ...emptyInventory, ...sudo },
        sequence,
      }),
    connect: () => {
      disconnect = connect(database, node);
    },
    disconnect: () => disconnect(),
    log: reporter.log,
    report,
  };
}

/**
 * Records a run of `update` that stopped in its stage `stage`, whose steps `applied` completed their
 * apply on the Node of `agent`, and whose step `interrupted` its Agent's restart cut short.
 */
export function stoppedRun(
  database: Database,
  node: NodeIdentity,
  { log, report }: Pick<ReturnType<typeof readyNode>, 'log' | 'report'>,
  {
    applied = [],
    inputs = { version: '2.4.0' },
    interrupted,
    stage,
  }: {
    readonly applied?: readonly string[];
    readonly inputs?: Readonly<Record<string, string>>;
    readonly interrupted?: string;
    readonly stage: string;
  },
) {
  const store = procedureStore(database);
  const identity = newProcedureRunIdentity();
  store.record(
    {
      digest: 'd'.repeat(64),
      from: undefined,
      identity,
      inputs,
      onFailure: 'stop',
      procedure: 'update',
      stages: [{ name: stage, nodes: [{ node, steps: [] }] }],
    },
    at(1),
  );
  const run = newRunIdentity();
  const steps = [...applied, ...(interrupted === undefined ? [] : [interrupted])];
  const operations = steps.map((name) => ({
    attended: false,
    barrier: false,
    formula: 'procedures.step',
    formulaVersion: 2,
    id: `procedures.step:update.${stage}.${name}`,
    inputs: {},
    requires: [],
  }));
  const at0 = { run: identity, stage: 0 };
  runStore(database).recordPending(node, run, log, operations, at(1), false, [], at0);
  const ids = operations.map(({ id }) => id);
  const entry = (operation: string, more: Readonly<Record<string, string | true>>) => ({
    kind: 'operation' as const,
    payload: { operation, run, ...more },
  });
  report({
    extra: [
      { kind: 'run', payload: { event: 'accepted', operations: ids, run } },
      ...ids.map((id) => entry(id, { status: 'working' })),
    ],
  });
  report({
    extra: [
      ...ids.map((id, index) =>
        entry(
          id,
          index < applied.length
            ? { applyStarted: true, detail: 'apply exited 0', status: 'completed' }
            : { detail: 'stopped', interrupted: true, status: 'failed' },
        ),
      ),
      { kind: 'run', payload: { event: 'ended', run } },
    ],
  });
  store.stop(identity, 'It stopped.', at(2));
  return identity;
}

const emptyInventory: Inventory = {
  account: 'user',
  architecture: 'arm64',
  collectedAt: '2026-12-17T12:00:00.000Z',
  cores: 2,
  cpu: 'arm64',
  disks: [],
  facts: {},
  groups: ['staff'],
  issues: [],
  locations: [],
  memoryBytes: 2048,
  platform: 'Linux',
  release: '13',
  software: [],
};
