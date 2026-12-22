import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { writeCheckout } from '@handspike/hub/src/apply/fixture.js';
import { procedureStore } from '@handspike/hub/src/database/procedures.js';
import type { ProcedureRunIdentity } from '@handspike/hub/src/database/procedures.js';
import { composeProcedure } from '@handspike/hub/src/procedures/plan.js';
import { describeStatus, procedureStatus } from '@handspike/hub/src/procedures/status.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { intervalSeconds, startRoundTrip, stopRoundTrip, until } from './round-trip-fixture.js';

// A procedure that mixes stages of steps with rollout stages on one Node, between the real Hub and
// the real Agent: docs/procedures.md, "How a rollout stage runs". No check-in falls between two
// stages, so what the Hub last heard of a listed step can be older than the stage before.

const recipe = (text: string) => `recipes:
  service:
    inputs: [text]
    files:
      "~/service.conf": {content: "\${text}"}
    steps:
      running:
        check: test -f running || exit 1
        apply: echo started >> starts; touch running
use:
  service: {recipe: service, with: {text: "${text}"}}
`;
const recipes = 'layers/base/recipes.yaml';
const stages = (...each: readonly string[]) =>
  `stages:\n${each.map((stage) => `  - ${stage}\n`).join('')}`;
const stop = '{name: stop, on: {node: node-a}, steps: [{name: stop, apply: rm -f running}]}';
const prepare = '{name: prepare, on: {node: node-a}, steps: [{name: prepare, apply: "true"}]}';
const deliver = '{name: deliver, on: {node: node-a}, rollout: [{use: service}]}';
const verify = `{name: verify, on: {node: node-a}, steps: [{name: verify, apply: 'test -f running && echo up >> seen || echo DOWN >> seen'}]}`;

/** A Node that has run the whole of `procedure` once, and checked in since. */
async function delivered(procedure: string) {
  const fleet = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ngrants: [apply]\n',
    'fleet/procedures/update.yaml': procedure,
    [recipes]: recipe('one'),
  });
  const trip = await startRoundTrip(makeScratchDirectory('agent-mixed-stages'), {
    drift: true,
    fleet,
  });
  onTestFinished(async () => stopRoundTrip(trip));
  const { agent, hub } = trip;
  const { database } = hub;
  const runner = await hub.serveProcedures();
  const file = (name: string) => join(agent.home, name);
  const status = (run: ProcedureRunIdentity) =>
    procedureStatus(database, procedureStore(database).get(run)!);
  const idle = async () => {
    await agent.queue.idle();
    await agent.loop.idle();
  };
  const checkIn = async () => {
    hub.advanceClock(intervalSeconds * 1000);
    agent.timers.fire('check-in');
    await idle();
  };
  const roll = async (from?: string) => {
    const request = { from, inputs: new Map<string, string>(), procedure: 'update' };
    const { digest } = await composeProcedure({ checkout: fleet, database }, request);
    const answer = await runner.start({ ...request, digest });
    if (answer.outcome !== 'started') {
      throw new Error(JSON.stringify(answer));
    }
    await until(() => status(answer.run).state !== 'running', 'the procedure ends');
    await idle();
    return describeStatus(status(answer.run)).join('\n');
  };
  await checkIn();
  await roll();
  await checkIn();
  return {
    checkIn,
    edit: (text: string) => writeFileSync(join(fleet, recipes), recipe(text)),
    read: (name: string) => (existsSync(file(name)) ? readFileSync(file(name), 'utf8') : undefined),
    remove: (name: string) => {
      rmSync(file(name));
    },
    roll,
  };
}

test('a rollout stage brings back a listed step that an earlier step stage undid', async () => {
  const { edit, read, roll } = await delivered(stages(stop, deliver));
  expect(read('running')).toBeDefined();
  edit('two');
  expect(await roll()).toContain('step service.running: completed, apply exited 0');
  expect([read('running'), read('service.conf')]).toEqual(['', 'two']);
}, 60_000);

test('no stage after a rollout stage starts while a listed step does not hold', async () => {
  const { edit, read, roll } = await delivered(stages(stop, deliver, verify));
  edit('two');
  await roll();
  expect(read('seen')).toBe('up\nup\n');
}, 60_000);

test('a stage started with --from brings back what the stages before it may have undone', async () => {
  const { read, remove, roll } = await delivered(stages(stop, deliver));
  remove('running');
  await roll('deliver');
  expect(read('running')).toBeDefined();
}, 60_000);

test('control: the stage brings the step back once a check-in has found that it does not hold', async () => {
  const { checkIn, read, remove, roll } = await delivered(stages(stop, deliver));
  remove('running');
  await checkIn();
  await roll('deliver');
  expect(read('running')).toBeDefined();
}, 60_000);

test('control: a listed step that still holds after an earlier stage does not run its apply again', async () => {
  const { read, roll } = await delivered(stages(prepare, deliver));
  expect(await roll()).toContain('step service.running: completed, already holds');
  expect(read('starts')).toBe('started\n');
}, 60_000);
