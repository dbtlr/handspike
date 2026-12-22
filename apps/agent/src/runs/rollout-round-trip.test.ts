import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { writeCheckout } from '@handspike/hub/src/apply/fixture.js';
import { behindStore } from '@handspike/hub/src/database/behind.js';
import { procedureStore } from '@handspike/hub/src/database/procedures.js';
import type { ProcedureRunIdentity } from '@handspike/hub/src/database/procedures.js';
import { composeProcedure } from '@handspike/hub/src/procedures/plan.js';
import { procedureStatus } from '@handspike/hub/src/procedures/status.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import {
  intervalSeconds,
  node,
  startRoundTrip,
  stopRoundTrip,
  until,
} from './round-trip-fixture.js';

// Rollout stages between the real Hub and the real Agent: docs/procedures.md, "Roll out declarations
// in a stage", on one Node with real files and Bash in a scratch home. The rig proves them across
// two Nodes.

const recipe = (text: string) => `recipes:
  service:
    inputs: [text]
    files:
      "~/service.conf": {content: "\${text}"}
    steps:
      install:
        inputs: {TEXT: "\${text}"}
        check: test "$(cat installed 2>/dev/null)" = "$TEXT" || exit 1
        apply: printf '%s' "$TEXT" > installed
use:
  service: {recipe: service, with: {text: "${text}"}}
`;
const recipes = 'layers/base/recipes.yaml';
const procedure = `stages:
  - name: only
    on: {node: node-a}
    rollout: [{use: service}]
`;

async function fixture(files: Readonly<Record<string, string>> = {}) {
  const fleet = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ngrants: [apply]\n',
    'fleet/procedures/update.yaml': procedure,
    'layers/base/files/.other': 'one',
    [recipes]: recipe('one'),
    ...files,
  });
  const trip = await startRoundTrip(makeScratchDirectory('agent-rollout'), { drift: true, fleet });
  onTestFinished(async () => stopRoundTrip(trip));
  const { hub } = trip;
  const { database } = hub;
  const runner = await hub.serveProcedures();
  const file = (name: string) => join(trip.agent.home, name);
  const read = (name: string) =>
    existsSync(file(name)) ? readFileSync(file(name), 'utf8') : undefined;
  const status = (run: ProcedureRunIdentity) =>
    procedureStatus(database, procedureStore(database).get(run)!);
  const idle = async () => {
    await trip.agent.queue.idle();
    await trip.agent.loop.idle();
  };
  return {
    behind: () => behindStore(database).get(node) !== undefined,
    checkIn: async () => {
      // Past the wait that follows a run, so that catch-up may push.
      hub.advanceClock(intervalSeconds * 1000);
      trip.agent.timers.fire('check-in');
      await idle();
    },
    edit: (path: string, text: string) => writeFileSync(join(fleet, path), text),
    file,
    hub,
    idle,
    read,
    roll: async () => {
      const request = { from: undefined, inputs: new Map<string, string>(), procedure: 'update' };
      const { digest } = await composeProcedure({ checkout: fleet, database }, request);
      const answer = await runner.start({ ...request, digest });
      if (answer.outcome !== 'started') {
        throw new Error(JSON.stringify(answer));
      }
      await until(() => status(answer.run).state !== 'running', 'the procedure ends');
      return answer.run;
    },
    status,
    trip,
  };
}

/** The Node's own apply, as `handspike apply` sends it, once its run has ended. */
async function apply({ hub, idle }: Awaited<ReturnType<typeof fixture>>) {
  const cli = hub.cli();
  // oxlint-disable-next-line eslint/prefer-spread -- the request of the CLI, not a function call.
  const answer = await cli.apply();
  await idle();
  return answer;
}

test('an apply and catch-up hold a listed change, the stage delivers it, and drift is then repaired', async () => {
  const trip = await fixture();
  const { behind, checkIn, edit, file, read, roll, status } = trip;
  await checkIn();
  const first = await apply(trip);
  expect(first).toMatchObject({ outcome: 'pushed' });
  expect(read('.other')).toBe('one');
  expect(read('service.conf')).toBeUndefined();
  expect(read('installed')).toBeUndefined();
  await checkIn();
  expect(behind()).toBe(false);

  const run = await roll();
  expect(status(run)).toMatchObject({ catchUp: [], state: 'completed' });
  expect([read('service.conf'), read('installed')]).toEqual(['one', 'one']);

  edit(recipes, recipe('two'));
  await checkIn();
  expect(await apply(trip)).toMatchObject({ behind: null, outcome: 'held' });
  expect([read('service.conf'), read('installed')]).toEqual(['one', 'one']);

  // Back at the released text, an ordinary apply repairs what drifted.
  edit(recipes, recipe('one'));
  rmSync(file('installed'));
  await checkIn();
  await apply(trip);
  expect(read('installed')).toBe('one');
}, 60_000);

test('a Node that was off during the last stage takes the release when it returns, with no command', async () => {
  const { behind, checkIn, edit, read, roll, status, trip } = await fixture();
  await checkIn();
  await roll();
  edit(recipes, recipe('two'));
  await trip.stopAgent();
  const run = await roll();
  expect(status(run)).toMatchObject({ catchUp: ['node-a'], state: 'completed' });
  expect(read('installed')).toBe('one');
  await trip.restartAgent();
  await until(() => read('installed') === 'two', 'catch-up delivers the release');
  await trip.agent.queue.idle();
  await trip.agent.loop.idle();
  await checkIn();
  expect(read('service.conf')).toBe('two');
  expect(behind()).toBe(false);
  expect(status(run).catchUp).toEqual([]);
}, 60_000);

const chain = (consumer: string) => `producer:
  outputs: [place]
  check: |
    test -f producer || exit 1
    printf '%s' "$HOME/place" > "$HANDSPIKE_OUTPUTS/place"
  apply: echo applied >> applies; touch producer
consumer:
  inputs: {PLACE: {step: producer, output: place}, TEXT: ${consumer}}
  check: test "$(cat consumer 2>/dev/null)" = "$TEXT $PLACE" || exit 1
  apply: printf '%s' "$TEXT $PLACE" > consumer
`;

test('a listed step reads an unlisted step’s output, whose apply never runs in the stage', async () => {
  const scripts = 'layers/base/scripts.yaml';
  const trip = await fixture({
    'fleet/procedures/update.yaml':
      'stages: [{name: only, on: {node: node-a}, rollout: [{step: consumer}]}]',
    [recipes]: '',
    [scripts]: chain('one'),
  });
  const { checkIn, edit, file, read, roll, status } = trip;
  await checkIn();
  await apply(trip);
  await checkIn();
  await roll();
  const place = `${trip.trip.agent.home}/place`;
  expect(read('consumer')).toBe(`one ${place}`);
  expect(read('applies')).toBe('applied\n');

  // The producer drifts after the Node's last report, so the Hub still plans to read it.
  edit(scripts, chain('two'));
  rmSync(file('producer'));
  const run = await roll();
  expect(status(run)).toMatchObject({
    reason: expect.stringMatching(
      /scripts\.outputs:producer failed on node-a.*its apply does not run/u,
    ),
    state: 'stopped',
  });
  expect(read('consumer')).toBe(`one ${place}`);
  expect(read('applies')).toBe('applied\n');
}, 60_000);
