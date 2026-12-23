import type { Database } from 'bun:sqlite';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, onTestFinished, test } from 'vite-plus/test';

import { accessFixture } from '../access/fixture.js';
import { at } from '../apply/fixture.js';
import { recordAccessRoute } from '../database/access-routes.js';
import { attemptInputsEntry, latestAttempt } from '../database/attempts.js';
import { openDatabase } from '../database/open.js';
import { newProcedureRunIdentity, procedureStore } from '../database/procedures.js';
import { failedNetworkChange } from '../network/fixture.js';
import { hubStore } from '../store/store.js';
import { procedureCheckout, readyNode, stoppedRun } from './fixture.js';
import { describeRollbackPlan, planRollback } from './rollback-plan.js';

// Planning a rollback by command: docs/procedures.md, "Roll back by command".

const version = '0.4.0';
const nodeA = nodeIdentitySchema.parse('node-a');
const file = 'fleet/procedures/update.yaml';

let database: Database;

beforeEach(() => {
  database = openDatabase(join(makeScratchDirectory('hub-rollback-plan'), 'hub.db'));
  onTestFinished(() => database.close());
});

const text = `inputs: [version]
stages:
  - name: server
    on: {node: node-a}
    steps:
      - {name: find, check: find it, apply: x, outputs: [place]}
      - name: install
        inputs: {VERSION: "\${version}", PLACE: {step: find, output: place}}
        check: test installed
        apply: install
        down: uninstall
      - {name: note, apply: note}
      - {name: migrate, inputs: {PORT: "\${port}"}, apply: migrate, down: unmigrate}
  - name: clients
    on: {tag: client}
    steps: [{name: go, apply: go, down: back}]
`;
const checkoutOf = (procedure = text, files: Readonly<Record<string, string>> = {}) =>
  procedureCheckout({ [file]: procedure, ...files });
/** One stage on node-a with these steps. */
const oneStage = (steps: string) =>
  checkoutOf(
    `inputs: [version]\nstages: [{name: server, on: {node: node-a}, steps: [${steps}]}]\n`,
  );
const plan = async (checkout: string, procedure = 'update') =>
  planRollback({ checkout, database, version }, procedure);
const digest = async (checkout: string) => (await plan(checkout)).digest;

const inServer = { applied: ['install', 'note'], interrupted: 'migrate', stage: 'server' };
const stopped = (left: Parameters<typeof stoppedRun>[3] = inServer) => {
  const agent = readyNode(database, nodeA);
  return { agent, run: stoppedRun(database, nodeA, agent, left) };
};

test('the plan shows each down in the order it runs, marks an unknown outcome and names what stays', async () => {
  const { run } = stopped();
  const planned = await plan(checkoutOf());
  expect(planned).toEqual({
    digest: expect.stringMatching(/^[0-9a-f]{64}$/u),
    inputs: { version: '2.4.0' },
    latestRun: { endedAt: at(2), state: 'stopped' },
    left: [{ action: true, node: 'node-a', stage: 'server', step: 'note', why: 'no-down' }],
    procedure: 'update',
    stages: [
      {
        name: 'server',
        nodes: [
          {
            downs: [
              {
                action: true,
                description: 'run the down of migrate (user)',
                down: 'unmigrate',
                inputs: { PORT: '8080' },
                name: 'migrate',
                unknown: 'apply',
              },
              {
                action: false,
                check: 'test installed',
                description: 'run the down of install (user, check as user)',
                down: 'uninstall',
                inputs: { PLACE: { output: 'place', step: 'find' }, VERSION: '2.4.0' },
                name: 'install',
                reads: [{ check: 'find it', name: 'find' }],
              },
            ],
            node: 'node-a',
          },
        ],
      },
    ],
    warnings: [],
  });
  expect(describeRollbackPlan(planned)).toEqual([
    `update: rollback of the attempt that stopped ${at(2)}.`,
    'Inputs: version=2.4.0',
    'Stage server:',
    '  node-a',
    '    run the down of migrate (user) [outcome unknown: its apply may not have run]',
    '      PORT=8080',
    '    run the down of install (user, check as user)',
    '      VERSION=2.4.0',
    '      PLACE from output place of step find',
    'Left in place:',
    '  Stage server, node-a: note declares no down.',
    `Digest: ${planned.digest}`,
  ]);
  // It records nothing.
  expect(procedureStore(database).latest('update')?.identity).toBe(run);
  expect(procedureStore(database).latestRollback('update')).toBeUndefined();
});

test('the plan names a step and a Node that the folder no longer declares, and reaches a Node no stage selects', async () => {
  const { agent } = stopped();
  const nodeB = nodeIdentitySchema.parse('node-b');
  stoppedRun(database, nodeA, agent, { applied: ['gone'], stage: 'server' });
  stoppedRun(database, nodeB, readyNode(database, nodeB), { applied: ['go'], stage: 'clients' });
  const checkout = checkoutOf(text.replace('{node: node-a}', '{tag: nothing}'));
  rmSync(join(checkout, 'fleet/hosts/node-b.yaml'));
  const planned = await plan(checkout);
  expect(planned.stages.map(({ name }) => name)).toEqual(['server']);
  expect(planned.left.map(({ why }) => why)).toEqual([
    'node-undeclared',
    'no-down',
    'step-undeclared',
  ]);
  expect(describeRollbackPlan(planned)).toEqual(
    expect.arrayContaining([
      '  Stage clients, node-b: go stays, because the Fleet configuration no longer declares node-b.',
      '  Stage server, node-a: the procedure no longer declares gone.',
    ]),
  );
});

test('a sensitive input value is shown redacted', async () => {
  stopped({ applied: ['go'], inputs: { 'api-token': 'plain-words-9317' }, stage: 'server' });
  const planned = await plan(
    checkoutOf(`inputs: [api-token]
stages: [{name: server, on: {node: node-a}, steps: [{name: go, inputs: {A: "\${api-token}"}, apply: x, down: y}]}]`),
  );
  const shown = `${JSON.stringify(planned)}\n${describeRollbackPlan(planned).join('\n')}`;
  expect(shown).not.toContain('plain-words-9317');
  expect(shown).toContain('<redacted');
});

test('the digest binds each down, the checks that run for it, its variables and the kept input values', async () => {
  const { agent } = stopped();
  const before = await digest(checkoutOf());
  expect(await digest(checkoutOf())).toBe(before);
  const edited = async (was: string, is: string) => digest(checkoutOf(text.replace(was, is)));
  expect(await edited('down: unmigrate', 'down: other')).not.toBe(before);
  expect(await edited('check: test installed', 'check: test other')).not.toBe(before);
  expect(await edited('check: find it', 'check: find other')).not.toBe(before);
  const port = { 'layers/base/variables.yaml': 'port: 9090\n' };
  expect(await digest(checkoutOf(text, port))).not.toBe(before);
  // What no down receives is not bound: a step that stays, a selector, a stage with nothing in place.
  expect(await edited('apply: note', 'apply: other')).toBe(before);
  expect(await edited('on: {node: node-a}', 'on: {tag: client}')).toBe(before);
  expect(await edited('down: back', 'down: other')).toBe(before);
  // Bound also where no down takes the value.
  const plain = oneStage('{name: go, apply: x, down: y}');
  stoppedRun(database, nodeA, agent, { applied: ['go'], stage: 'server' });
  const kept = await digest(plain);
  const entry = attemptInputsEntry(latestAttempt(database, 'update')!);
  hubStore(database).put(entry, '{"version":"2.5.0"}');
  expect(await digest(plain)).not.toBe(kept);
});

test('a procedure that never ran, or whose file cannot be read, is refused', async () => {
  await expect(plan(checkoutOf())).rejects.toThrow(/update has not run on this Hub/u);
  stopped();
  const checkout = checkoutOf();
  writeFileSync(join(checkout, file), 'stages: 1\n');
  await expect(plan(checkout)).rejects.toThrow(/update\.yaml is invalid/u);
  rmSync(join(checkout, file));
  await expect(plan(checkout)).rejects.toThrow(/update/u);
});

test('an attempt with no step in place that declares a down is refused', async () => {
  stopped({ applied: ['note'], stage: 'server' });
  await expect(plan(checkoutOf())).rejects.toThrow(/no step in place that declares a down/u);
});

test('a procedure with a run still going is refused', async () => {
  stopped();
  procedureStore(database).record(
    {
      digest: 'd'.repeat(64),
      from: undefined,
      identity: newProcedureRunIdentity(),
      inputs: {},
      onFailure: 'stop',
      procedure: 'update',
      stages: [],
    },
    at(3),
  );
  await expect(plan(checkoutOf())).rejects.toThrow(/A run of update is still going/u);
});

test('input values the store lost are refused, unless the procedure took none', async () => {
  const lose = () =>
    database.run('DELETE FROM store_entry WHERE name GLOB ?', ['procedure-inputs/*']);
  const { agent } = stopped();
  lose();
  await expect(plan(checkoutOf())).rejects.toThrow(/no longer holds the input values/u);
  stoppedRun(database, nodeA, agent, { applied: ['go'], inputs: {}, stage: 'server' });
  lose();
  const none = checkoutOf(
    'stages: [{name: server, on: {node: node-a}, steps: [{name: go, apply: x, down: y}]}]',
  );
  expect((await plan(none)).stages).toHaveLength(1);
});

test('a down that changes the network is marked with its checks, and refused where they need the identity file', async () => {
  const checkout = oneStage('{name: route, changesNetwork: true, apply: x, down: y}');
  stopped({ applied: ['route'], stage: 'server' });
  const planned = await plan(checkout);
  expect(planned.stages[0]?.nodes[0]?.downs).toMatchObject([{ network: 'agent' }]);
  expect(describeRollbackPlan(planned)).toContain(
    '      changes the network, then must pass a fresh Agent connection and a successful Hub call',
  );
  const { ssh } = await accessFixture();
  recordAccessRoute(database, nodeA, ssh);
  await expect(plan(checkout)).rejects.toThrow(/step route.*node-a.*identity file/u);
});

test('downs that are more than one run carries are refused', async () => {
  stopped({ applied: ['s0', 's1'], stage: 'server' });
  const large = oneStage(
    `{name: s0, apply: x, down: "${'x'.repeat(3_000_000)}"},{name: s1, apply: x, down: "${'x'.repeat(3_000_000)}"}`,
  );
  await expect(plan(large)).rejects.toThrow(
    /the rollback of stage server is \d+ bytes for node-a, and one run carries at most/u,
  );
});

test('a Node that the start would refuse is a warning', async () => {
  const { agent } = stopped();
  agent.disconnect();
  expect((await plan(checkoutOf())).warnings).toEqual([
    expect.stringMatching(/^node-a is not Ready/u),
  ]);
  agent.connect();
  failedNetworkChange(database, nodeA, at(3));
  const planned = await plan(checkoutOf());
  expect(planned.warnings.join('\n')).toMatch(/node-a has a network recovery hold/u);
  expect(describeRollbackPlan(planned).join('\n')).toMatch(/Warnings \(\d\):\n {2}node-a/u);
});

test('an elevated down warns unless the Node’s rules are known to allow it without a password', async () => {
  const { agent } = stopped({ applied: ['plain', 'root'], stage: 'server' });
  const checkout = oneStage(
    '{name: plain, apply: x, down: y},{name: root, elevation: root, apply: x, down: y}',
  );
  expect((await plan(checkout)).warnings).toEqual([
    expect.stringMatching(
      /^node-a: the down of step root of stage server needs full passwordless sudo/u,
    ),
  ]);
  agent.answerSudo({ fullPasswordlessSudo: 'allowed' });
  expect((await plan(checkout)).warnings).toEqual([]);
});
