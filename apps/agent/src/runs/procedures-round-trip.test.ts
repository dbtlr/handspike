import { cpSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Formula } from '@handspike/engine/formula/formula.js';
import { builtInFormulas } from '@handspike/engine/formulas/index.js';
import { writeCheckout } from '@handspike/hub/src/apply/fixture.js';
import { readActivity } from '@handspike/hub/src/database/activity.js';
import { stepsInPlace } from '@handspike/hub/src/database/attempts.js';
import { behindStore } from '@handspike/hub/src/database/behind.js';
import { networkHold } from '@handspike/hub/src/database/network-hold.js';
import { procedureStore } from '@handspike/hub/src/database/procedures.js';
import type { ProcedureRunIdentity } from '@handspike/hub/src/database/procedures.js';
import { composeProcedure } from '@handspike/hub/src/procedures/plan.js';
import { procedureStatus } from '@handspike/hub/src/procedures/status.js';
import { scanFolder } from '@handspike/testing/leaks.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { endedByHubDetail } from './queue.js';
import { node, startRoundTrip, stopRoundTrip, until } from './round-trip-fixture.js';

// Procedures between the real Hub and the real Agent: docs/procedures.md, on one Node with real Bash
// in a scratch home. The rig proves the order across two Nodes.

/** Waits until the test lets it go on, so the test acts while the step works. */
const hold = (name: string) =>
  `touch ${name}.started; until test -f ${name}.release; do sleep 0.02; done`;

const procedure = (stages: string) => `inputs: [version]\nstages:\n${stages}`;

const update = procedure(`  - name: server
    on: {node: node-a}
    steps:
      - name: backup
        outputs: [place]
        apply: |
          echo "backup" >> log
          printf '%s' "$HOME/backup" > "$HANDSPIKE_OUTPUTS/place"
      - name: install
        inputs: {VERSION: "\${version}", PLACE: {step: backup, output: place}}
        check: test "$(cat installed 2>/dev/null)" = "$VERSION $PLACE" || exit 1
        apply: |
          echo "install" >> log
          printf '%s' "$VERSION $PLACE" > installed
  - name: finish
    on: {tag: dev}
    steps:
      - {name: finish, apply: echo "finish" >> log}
`);

async function fixture(
  text: string,
  { formulas, scripts }: { formulas?: ReadonlyMap<string, Formula>; scripts?: string } = {},
) {
  const fleet = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ntags: [dev]\ngrants: [apply]\n',
    'fleet/procedures/update.yaml': text,
    ...(scripts === undefined ? {} : { 'layers/base/scripts.yaml': scripts }),
  });
  const scratch = makeScratchDirectory('agent-procedures');
  const trip = await startRoundTrip(scratch, {
    drift: true,
    fleet,
    ...(formulas === undefined ? {} : { formulas }),
  });
  onTestFinished(async () => stopRoundTrip(trip));
  const { hub } = trip;
  // The clock the Hub measures its waits by, which only a test moves, and how often it was read.
  const clock = { looks: 0, waited: 0 };
  const elapsed = () => {
    clock.looks += 1;
    return clock.waited;
  };
  let runner = await hub.serveProcedures(elapsed);
  const file = (name: string) => join(trip.agent.home, name);
  const ask = async (from?: string, version = '2.4.0') => {
    const request = { from, inputs: new Map([['version', version]]), procedure: 'update' };
    const { digest } = await composeProcedure({ checkout: fleet, database: hub.database }, request);
    return runner.start({ ...request, digest });
  };
  const status = (run: ProcedureRunIdentity) =>
    procedureStatus(hub.database, procedureStore(hub.database).get(run)!);
  return {
    ask,
    clock,
    ended: async (run: ProcedureRunIdentity) => {
      await until(() => status(run).state !== 'running', 'the procedure ends');
      await trip.agent.queue.idle();
      await trip.agent.loop.idle();
      return status(run);
    },
    exists: (name: string) => existsSync(file(name)),
    hub,
    log: () => (existsSync(file('log')) ? readFileSync(file('log'), 'utf8').split('\n') : []),
    release: (name: string) => writeFileSync(file(`${name}.release`), ''),
    restartHub: async () => {
      runner = await hub.serveProcedures(elapsed);
    },
    scratch,
    /** Lets the Hub look again a few times, so it has seen what the test just did. */
    seen: async () => {
      const before = clock.looks;
      await until(() => clock.looks > before + 2, 'the Hub looks again');
    },
    start: async (from?: string, version?: string) => {
      const answer = await ask(from, version);
      if (answer.outcome !== 'started') {
        throw new Error(JSON.stringify(answer));
      }
      return answer.run;
    },
    status,
    steps: (run: ProcedureRunIdentity) =>
      status(run).stages.flatMap(({ nodes }) =>
        nodes.flatMap(({ steps }) => steps.map((step) => `${step.name} ${step.status}`)),
      ),
    trip,
    working: async (name: string) =>
      until(() => existsSync(file(`${name}.started`)), `the step ${name} works`),
  };
}

test('a procedure runs its stages in order, repeats its actions and settles its checked steps, and leaves no declaration', async () => {
  const { ended, hub, log, start, status, trip } = await fixture(update);
  const inPlace = (run: ProcedureRunIdentity) =>
    stepsInPlace(hub.database, run).map(({ step, unknown }) => [step, unknown]);
  const first = await start();
  expect((await ended(first)).state).toBe('completed');
  expect(inPlace(first)).toEqual([
    ['backup', undefined],
    ['install', undefined],
    ['finish', undefined],
  ]);
  expect(log()).toEqual(['backup', 'install', 'finish', '']);
  // Nothing of a procedure is kept, so no check-in monitors it or runs it again.
  expect(trip.agent.kept?.all()).toEqual([]);
  trip.agent.timers.fire('check-in');
  await trip.agent.loop.idle();
  expect((await hub.cli().state()).drift?.things).toEqual([]);
  expect(behindStore(hub.database).get(node)).toBeUndefined();
  expect(log()).toHaveLength(4);
  // Starting again repeats the actions, and the check settles the step.
  const second = await start();
  expect((await ended(second)).state).toBe('completed');
  expect(log()).toEqual(['backup', 'install', 'finish', 'backup', 'finish', '']);
  expect(status(second).stages[0]?.nodes[0]?.steps[1]).toMatchObject({ detail: 'already holds' });
  // The second run is an attempt of its own, which did not make the settled step so.
  expect(inPlace(second).map(([step]) => step)).toEqual(['backup', 'finish']);
}, 30_000);

test('the activity audit log names the procedure and the stage, and holds no input value or output', async () => {
  const { ended, hub, scratch, start } = await fixture(update);
  expect((await ended(await start(undefined, 'plain-words-9317'))).state).toBe('completed');
  const activity = readActivity(hub.database, node);
  expect(new Set(activity.map(({ subject }) => subject))).toEqual(
    new Set([
      'procedures.step:update.server.backup',
      'procedures.step:update.server.install',
      'procedures.step:update.finish.finish',
    ]),
  );
  const text = JSON.stringify(activity);
  expect(text).not.toContain('plain-words-9317');
  expect(text).not.toContain(join(scratch, 'home', 'backup'));
  // The Agent keeps the inputs of a run in memory only.
  expect(scanFolder(join(scratch, 'agent'), 'plain-words-9317').holding).toEqual([]);
}, 30_000);

const held = procedure(`  - name: only
    on: {node: node-a}
    steps:
      - {name: first, apply: '${hold('first')}; echo first >> log'}
      - {name: second, apply: echo second >> log}
      - {name: third, apply: echo third >> log}
`);

test('a Node that returns after its limit starts no further step, and the status shows what it did', async () => {
  const { ask, clock, hub, log, release, seen, start, status, steps, trip, working } =
    await fixture(held);
  const run = await start();
  await working('first');
  await trip.agent.loop.idle();
  // The Node goes away. Its Agent finishes the step it was running, and waits with the next.
  hub.pauseRequests(true);
  hub.cutConnection();
  await until(() => !hub.links.openForCalls(node), 'the connection closes');
  await seen();
  clock.waited += 600_000;
  // The Agent still works the step, so only the procedure has ended.
  await until(() => status(run).state !== 'running', 'the procedure stops');
  expect(status(run).stages[0]?.nodes[0]?.outcome).toBe('unknown');
  expect(status(run).reason).toMatch(/node-a went away/u);
  release('first');
  await until(() => log().includes('first'), 'the Agent finishes the step it was running');
  await trip.agent.loop.idle();
  expect(log()).toEqual(['first', '']);
  expect(steps(run)).toEqual(['first working', 'second pending', 'third pending']);
  // The Node is not free until the Hub knows what it did.
  hub.resumeRequests();
  await until(() => hub.links.openForCalls(node), 'the Agent connects again');
  if (trip.agent.timers.has('retry')) {
    trip.agent.timers.fire('retry');
  }
  await until(
    () => status(run).stages[0]?.nodes[0]?.outcome === 'failed',
    'the Agent ends the run',
  );
  await trip.agent.queue.idle();
  expect(log()).toEqual(['first', '']);
  expect(steps(run)).toEqual(['first completed', 'second skipped', 'third skipped']);
  expect(status(run).stages[0]?.nodes[0]?.steps[1]?.detail).toBe(endedByHubDetail);
  expect(status(run).state).toBe('stopped');
  expect((await ask()).outcome).toBe('started');
}, 30_000);

test('a Node that returns in time goes on with its steps', async () => {
  const { clock, ended, hub, log, release, seen, start, trip, working } = await fixture(held);
  const run = await start();
  await working('first');
  await trip.agent.loop.idle();
  hub.pauseRequests(true);
  hub.cutConnection();
  await until(() => !hub.links.openForCalls(node), 'the connection closes');
  await seen();
  clock.waited += 599_000;
  release('first');
  await until(() => log().includes('first'), 'the Agent finishes the step it was running');
  hub.resumeRequests();
  await until(() => hub.links.openForCalls(node), 'the Agent connects again');
  await trip.agent.loop.idle();
  if (trip.agent.timers.has('retry')) {
    trip.agent.timers.fire('retry');
  }
  expect((await ended(run)).state).toBe('completed');
  expect(log()).toEqual(['first', 'second', 'third', '']);
}, 30_000);

test('a Hub that restarts during a stage goes on under the same approval and sends nothing twice', async () => {
  const { ended, log, release, restartHub, start, trip, working } = await fixture(
    `${held}  - {name: next, on: {node: node-a}, steps: [{name: last, apply: echo last >> log}]}\n`,
  );
  const run = await start();
  await working('first');
  await restartHub();
  release('first');
  expect((await ended(run)).state).toBe('completed');
  expect(log()).toEqual(['first', 'second', 'third', 'last', '']);
  expect(trip.agent.calls.filter((name) => name === 'run')).toHaveLength(2);
}, 30_000);

// The Agent dies while a step works: its state folder stays as it was at that moment, and the Hub
// hears nothing after it. The step itself goes on to its end, as a program can that outlives it.
async function crash(
  { hub, release, scratch, trip }: Awaited<ReturnType<typeof fixture>>,
  step: string,
) {
  await trip.agent.loop.idle();
  hub.pauseRequests(true);
  hub.cutConnection();
  cpSync(join(scratch, 'agent'), join(scratch, 'crashed'), { recursive: true });
  release(step);
  await trip.stopAgent();
  renameSync(join(scratch, 'agent'), join(scratch, 'lost'));
  renameSync(join(scratch, 'crashed'), join(scratch, 'agent'));
  hub.resumeRequests();
  await trip.restartAgent();
}

test('an action that an Agent restart interrupted is reported so, stops the procedure and never runs again', async () => {
  const all = await fixture(held);
  const { ended, log, start, steps, trip, working } = all;
  const run = await start();
  await working('first');
  await crash(all, 'first');
  const status = await ended(run);
  expect(status.reason).toMatch(
    /outcome of action first on node-a is unknown: The Agent stopped.*Check node-a/u,
  );
  expect(status.stages[0]?.nodes[0]?.outcome).toBe('unknown');
  expect(steps(run)).toEqual(['first interrupted', 'second skipped', 'third skipped']);
  trip.agent.timers.fire('check-in');
  await trip.agent.loop.idle();
  await trip.agent.queue.idle();
  expect(log().filter((line) => line === 'first').length).toBeLessThanOrEqual(1);
  expect(log()).not.toContain('second');
  expect(trip.agent.calls).not.toContain('run');
}, 30_000);

test('after a restart during a checked step, the next run’s check tells whether its work was done', async () => {
  const all = await fixture(
    procedure(`  - name: only
    on: {node: node-a}
    steps:
      - {name: first, check: test -f done || exit 1, apply: '${hold('first')}; echo first >> log; touch done'}
`),
  );
  const { ended, log, start, status, steps, working } = all;
  const run = await start();
  await working('first');
  await crash(all, 'first');
  expect((await ended(run)).reason).toMatch(
    /outcome of step first on node-a is unknown: The Agent stopped.*its check tells/u,
  );
  expect(steps(run)).toEqual(['first interrupted']);
  await until(() => all.exists('done'), 'the step’s own program ends');
  const next = await start();
  expect((await ended(next)).state).toBe('completed');
  expect(log()).toEqual(['first', '']);
  expect(status(next).stages[0]?.nodes[0]?.steps[0]?.detail).toBe('already holds');
}, 30_000);

const network = procedure(`  - name: only
    on: {node: node-a}
    steps:
      - {name: route, changesNetwork: true, apply: echo route >> log}
      - {name: later, apply: echo later >> log}
`);

test('a network change is followed by the fresh connection check, and success leaves the Node as it was', async () => {
  const { ended, hub, log, start } = await fixture(network);
  const before = hub.links.connectionFor(node);
  expect((await ended(await start())).state).toBe('completed');
  expect(hub.links.connectionFor(node)).not.toBe(before);
  expect(log()).toEqual(['route', 'later', '']);
  expect(networkHold(hub.database, node)).toBeNull();
  expect(behindStore(hub.database).get(node)).toBeUndefined();
}, 30_000);

test('a failed network check stops the procedure, leaves the hold, and refuses the next start', async () => {
  const { ask, ended, hub, log, start, trip } = await fixture(network);
  trip.onCall = async (call, serve) =>
    call.name === 'network' && (call.body as { action: string }).action === 'check'
      ? { body: { ...(call.body as object), node: 'another-node' }, status: 200 }
      : serve(call);
  const status = await ended(await start());
  expect(status.reason).toMatch(/action route failed on node-a.*network recovery hold/u);
  expect(log()).toEqual(['route', '']);
  expect(networkHold(hub.database, node)).not.toBeNull();
  // The step is no part of the Node's configuration, so only the hold says that the Node waits.
  expect(await hub.cli().state()).toMatchObject({
    behind: null,
    networkHold: { operation: expect.stringContaining('route') },
  });
  expect(await ask()).toMatchObject({
    outcome: 'refused',
    problems: [expect.stringContaining('network recovery hold')],
  });
}, 30_000);

test('an apply during a stage is not pushed and marks the Node behind, and the stage’s end lets it catch up', async () => {
  const { ended, exists, hub, release, start, trip, working } = await fixture(held, {
    scripts: 'own: {check: test -f own || exit 1, apply: touch own}\n',
  });
  const run = await start();
  await working('first');
  const cli = hub.cli();
  const plan = await cli.plan();
  if (plan.outcome !== 'planned') {
    throw new Error(JSON.stringify(plan));
  }
  expect(await cli.apply(plan.digest)).toMatchObject({
    outcome: 'not-pushed',
    refusal: { kind: 'run-in-progress' },
  });
  expect(behindStore(hub.database).get(node)?.reason).toBe('run-in-progress');
  release('first');
  expect((await ended(run)).state).toBe('completed');
  await until(() => {
    trip.agent.loop.reportNow();
    return exists('own');
  }, 'the catch-up reaches the Node without a wait');
}, 30_000);

test('an Agent that does not hold the formula keeps the run from starting, and is sent nothing', async () => {
  const older = new Map([...builtInFormulas].filter(([name]) => name !== 'procedures.step'));
  const { ask, trip } = await fixture(update, { formulas: older });
  expect(await ask()).toEqual({
    outcome: 'refused',
    problems: [expect.stringMatching(/cannot run a procedure's steps.*node update node-a/u)],
  });
  expect(trip.agent.calls).not.toContain('run');
}, 30_000);
