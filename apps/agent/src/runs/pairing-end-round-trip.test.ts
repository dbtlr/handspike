import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { writeCheckout } from '@handspike/hub/src/apply/fixture.js';
import { readActivity } from '@handspike/hub/src/database/activity.js';
import { behindStore } from '@handspike/hub/src/database/behind.js';
import { nodeCredentials } from '@handspike/hub/src/database/credentials.js';
import { networkHold } from '@handspike/hub/src/database/network-hold.js';
import { procedureStore } from '@handspike/hub/src/database/procedures.js';
import { runStore } from '@handspike/hub/src/database/runs.js';
import { readyNode } from '@handspike/hub/src/procedures/fixture.js';
import type { MachineChoices } from '@handspike/hub/src/procedures/machines.js';
import { composeProcedure } from '@handspike/hub/src/procedures/plan.js';
import { composeRollback } from '@handspike/hub/src/procedures/rollback-plan.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import {
  intervalSeconds,
  node,
  startRoundTrip,
  stopRoundTrip,
  until,
  version,
} from './round-trip-fixture.js';
import type { RoundTrip } from './round-trip-fixture.js';

// What the end of a pairing sets aside, between the real Hub and the real Agent: docs/pairing.md,
// "What a new pairing or a revocation sets aside". A round trip that starts again in the same folder
// without `resume` pairs the Node again on the Hub that held it.

async function fixture(files: Readonly<Record<string, string>>) {
  const fleet = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ngrants: [apply]\n',
    ...files,
  });
  const scratch = makeScratchDirectory('pairing-end');
  let trip = await startRoundTrip(scratch, { drift: true, fleet });
  onTestFinished(async () => stopRoundTrip(trip));
  return {
    fleet,
    /** Pairs the Node again: on the same machine, or on a new one with nothing of the old. */
    pairAgain: async (machine: 'same' | 'new', between: () => void = () => {}) => {
      await stopRoundTrip(trip);
      between();
      if (machine === 'new') {
        renameSync(join(scratch, 'agent'), join(scratch, 'agent-before'));
        renameSync(join(scratch, 'home'), join(scratch, 'home-before'));
      }
      trip = await startRoundTrip(scratch, { drift: true, fleet });
      await settled(trip);
      return trip;
    },
    scratch,
    trip,
  };
}

const settled = async ({ agent }: RoundTrip) => {
  await agent.queue.idle();
  await agent.loop.idle();
};
const applyNow = async ({ hub }: RoundTrip, approveNetwork = false) => {
  const plan = await hub.cli().plan();
  if (plan.outcome !== 'planned') {
    throw new Error(JSON.stringify(plan));
  }
  return hub.cli().apply(plan.digest, approveNetwork ? { approveNetwork } : {});
};
/** Reports as often as catch-up could need, past every wait it keeps. */
async function reportAgain(trip: RoundTrip) {
  for (let count = 0; count < 3; count += 1) {
    trip.hub.advanceClock(intervalSeconds * 1000);
    trip.agent.timers.fire('check-in');
    // oxlint-disable-next-line eslint/no-await-in-loop -- one report after another.
    await settled(trip);
  }
}

const step = (name: string) =>
  `${name}: {check: test -f ${name} || exit 1, apply: touch ${name}}\n`;

test.each(['same', 'new'] as const)(
  'work an apply owed the earlier pairing does not reach the %s machine until an operator applies',
  async (machine) => {
    const { fleet, pairAgain, trip } = await fixture({ 'layers/base/scripts.yaml': step('first') });
    await applyNow(trip);
    await settled(trip);
    await trip.stopAgent();
    writeFileSync(join(fleet, 'layers/base/scripts.yaml'), step('first') + step('owed'));
    expect(await applyNow(trip)).toMatchObject({ outcome: 'not-pushed' });
    expect(behindStore(trip.hub.database).get(node)).toBeDefined();

    const again = await pairAgain(machine);
    const owed = join(again.agent.home, 'owed');
    expect(behindStore(again.hub.database).get(node)).toBeUndefined();
    await reportAgain(again);
    expect(existsSync(owed)).toBe(false);
    expect(readActivity(again.hub.database, node, 100)).toContainEqual(
      expect.objectContaining({
        event: 'replaced',
        reason: expect.stringContaining('no longer behind'),
        subject: 'pairing',
      }),
    );

    expect(await applyNow(again)).toMatchObject({ outcome: 'pushed' });
    await settled(again);
    await until(() => existsSync(owed), 'the operator’s apply delivers the work');
  },
  60_000,
);

const update = `stages:
  - name: only
    on: {node: node-a}
    steps:
      - {name: make, apply: echo managed > service-data, down: rm service-data}
      - {name: stop, apply: exit 1}
`;

async function stoppedProcedure(trip: RoundTrip, checkout: string) {
  const runner = await trip.hub.serveProcedures();
  const { database } = trip.hub;
  const request = {
    from: undefined,
    inputs: new Map<string, string>(),
    onFailure: 'stop' as const,
    procedure: 'update',
  };
  const { digest } = await composeProcedure({ checkout, database }, request);
  const answer = await runner.start({ ...request, digest });
  if (answer.outcome !== 'started') {
    throw new Error(JSON.stringify(answer));
  }
  await until(() => procedureStore(database).get(answer.run)?.state === 'stopped', 'it stops');
  await settled(trip);
}

async function rollBack(trip: RoundTrip, checkout: string, machines?: MachineChoices) {
  const runner = await trip.hub.serveProcedures();
  const { database } = trip.hub;
  const { digest } = await composeRollback({ checkout, database }, 'update', machines);
  return runner.startRollback({ digest, machines, procedure: 'update' });
}

test('a rollback of the earlier machine’s work never runs on a new one', async () => {
  const { fleet, pairAgain, trip } = await fixture({ 'fleet/procedures/update.yaml': update });
  await stoppedProcedure(trip, fleet);
  const { database } = trip.hub;
  const reviewed = await composeRollback({ checkout: fleet, database }, 'update');

  const again = await pairAgain('new');
  const file = join(again.agent.home, 'service-data');
  writeFileSync(file, 'unrelated data of the new machine\n');
  const runner = await again.hub.serveProcedures();
  // The plan from before the pairing, then a fresh one that says nothing of the machine.
  expect(await runner.startRollback({ digest: reviewed.digest, procedure: 'update' })).toEqual({
    outcome: 'refused',
    problems: [expect.stringContaining('--machine node-a=same or --machine node-a=new')],
  });
  await expect(rollBack(again, fleet, new Map([[node, 'new']]))).rejects.toThrow(
    'nothing to roll back',
  );
  await settled(again);
  expect(readFileSync(file, 'utf8')).toBe('unrelated data of the new machine\n');
}, 60_000);

test.each(['stayed online', 'was away'] as const)(
  'a Node that %s finishes the step at work and runs no other once another Node of the stage is revoked',
  async (how) => {
    const { fleet, trip } = await fixture({
      'fleet/hosts/node-c.yaml': 'name: node-c\nos: debian\ntags: [client]\n',
      'fleet/procedures/update.yaml': `stages:
  - name: clients
    on: {tag: client}
    steps:
      - {name: backup, apply: touch started; until test -f go; do sleep 0.02; done; touch backup}
      - {name: install, apply: touch installed, down: rm installed}
`,
    });
    writeFileSync(
      join(fleet, 'fleet/hosts/node-a.yaml'),
      'name: node-a\nos: debian\ntags: [client]\n',
    );
    const { agent, hub } = trip;
    const { database } = hub;
    const nodeC = nodeIdentitySchema.parse('node-c');
    readyNode(database, nodeC, { now: hub.now, version });
    const runner = await hub.serveProcedures();
    const request = { from: undefined, inputs: new Map<string, string>(), procedure: 'update' };
    const { digest } = await composeProcedure({ checkout: fleet, database }, request);
    expect(await runner.start({ ...request, digest })).toMatchObject({ outcome: 'started' });
    const file = (name: string) => join(agent.home, name);
    await until(() => existsSync(file('started')), 'the first step works');
    await agent.loop.idle();
    if (how === 'was away') {
      hub.pauseRequests(true);
      hub.cutConnection();
      await until(() => !hub.links.openForCalls(node), 'the Node is away');
    }
    nodeCredentials(database).revoke(nodeC, hub.now());
    writeFileSync(file('go'), '');
    await until(() => existsSync(file('backup')), 'the first step ends');
    if (how === 'was away') {
      await until(() => agent.timers.has('retry'), 'a report goes unanswered');
      hub.resumeRequests();
      agent.timers.fire('retry');
    }
    const [run] = runStore(database).list(node);
    await until(() => hub.record(run!.run).endedAt !== undefined, 'the run ends');
    expect(hub.record(run!.run).operations.map(({ status }) => status)).toEqual([
      'completed',
      'skipped',
    ]);
    expect(existsSync(file('installed'))).toBe(false);
  },
  60_000,
);

test('a rollback still takes back the work of a machine whose credentials were replaced', async () => {
  const { fleet, pairAgain, trip } = await fixture({ 'fleet/procedures/update.yaml': update });
  await stoppedProcedure(trip, fleet);
  const again = await pairAgain('same');
  const file = join(again.agent.home, 'service-data');
  expect(await rollBack(again, fleet)).toMatchObject({ outcome: 'refused' });
  expect(existsSync(file)).toBe(true);

  const answer = await rollBack(again, fleet, new Map([[node, 'same']]));
  if (answer.outcome !== 'started') {
    throw new Error(JSON.stringify(answer));
  }
  const store = procedureStore(again.hub.database);
  await until(() => store.getRollback(answer.run)?.state === 'completed', 'it is rolled back');
  expect(existsSync(file)).toBe(false);
}, 60_000);

const route = 'route: {changesNetwork: true, check: test -f route || exit 1, apply: touch route}\n';

async function failNetworkChange(trip: RoundTrip) {
  trip.onCall = async (call, serve) =>
    call.name === 'network' && (call.body as { action: string }).action === 'check'
      ? { body: { code: 'network_held' }, status: 409 }
      : serve(call);
  await applyNow(trip, true);
  await settled(trip);
  trip.onCall = undefined;
  expect(networkHold(trip.hub.database, node)).toMatchObject({ phase: 'failed' });
}

test('the hold of a machine paired again binds the Hub from its first report, and can be cleared', async () => {
  const { pairAgain, trip } = await fixture({ 'layers/base/scripts.yaml': route });
  await failNetworkChange(trip);
  const again = await pairAgain('same');
  const { agent, hub } = again;
  const holds = () => [networkHold(hub.database, node) !== null, agent.queue.networkHeld()];
  expect(holds()).toEqual([true, true]);
  expect(await applyNow(again, true)).toMatchObject({ outcome: 'not-pushed' });
  expect(await hub.recovery.verify(node)).toMatchObject({ outcome: 'verified' });
  expect(await applyNow(again, true)).not.toMatchObject({ outcome: 'not-pushed' });
  await settled(again);
  expect(holds()).toEqual([false, false]);
}, 60_000);

test('the hold of the earlier machine does not bind a new one', async () => {
  const { pairAgain, trip } = await fixture({ 'layers/base/scripts.yaml': route });
  await failNetworkChange(trip);
  const again = await pairAgain('new');
  await reportAgain(again);
  expect(networkHold(again.hub.database, node)).toBeNull();
  expect(await applyNow(again, true)).toMatchObject({ outcome: 'pushed' });
}, 60_000);

test('a machine paired again keeps its log although its Agent holds the acceptance of a run set aside', async () => {
  const { pairAgain, scratch, trip } = await fixture({ 'layers/base/scripts.yaml': step('first') });
  const { database } = trip.hub;
  // The Agent takes the push, and neither its answer nor its report reaches the Hub.
  trip.onReport = async () => ({ kind: 'no-answer', reason: 'cut' });
  trip.onCall = async (call, serve) => {
    const answer = await serve(call);
    trip.hub.cutConnection();
    return call.name === 'run' ? Promise.withResolvers<typeof answer>().promise : answer;
  };
  const applying = applyNow(trip);
  await until(() => runStore(database).awaiting(node).length > 0, 'the push goes unanswered');
  const log = trip.agent.sent.at(-1)!.log.identity;
  nodeCredentials(database).revoke(node, trip.hub.now());
  await applying.catch(() => {});
  const [run] = runStore(database).list(node);
  expect(run).toMatchObject({ outcome: 'withdrawn' });

  const again = await pairAgain('same');
  expect(again.agent.sent.at(-1)!.log.identity).toBe(log);
  expect(existsSync(join(scratch, 'home', 'first'))).toBe(false);
  expect(runStore(again.hub.database).get(run!.run)).toMatchObject({ outcome: 'withdrawn' });
  await applyNow(again);
  await settled(again);
  expect(existsSync(join(scratch, 'home', 'first'))).toBe(true);
}, 60_000);
