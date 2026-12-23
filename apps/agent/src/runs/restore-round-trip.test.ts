import {
  copyFileSync,
  cpSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { hub as hubCommands } from '@handspike/hub/src/application.js';
import { writeCheckout } from '@handspike/hub/src/apply/fixture.js';
import { openDatabase } from '@handspike/hub/src/database/open.js';
import { pairForTest } from '@handspike/hub/src/database/pairing-fixture.js';
import { procedureStore, runsToEnd } from '@handspike/hub/src/database/procedures.js';
import { runStore } from '@handspike/hub/src/database/runs.js';
import { composeProcedure } from '@handspike/hub/src/procedures/plan.js';
import { RestoreHoldError } from '@handspike/hub/src/store/state.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { node, startRoundTrip, stopRoundTrip, until } from './round-trip-fixture.js';
import type { RoundTrip } from './round-trip-fixture.js';

// A Hub whose database was replaced by an earlier copy of it, with the real Agent, which knows what
// ran since: docs/hub-store.md, "Restore a database on the same Hub".

const working = (name: string) =>
  `touch ${name}.started; until test -f ${name}.release; do sleep 0.02; done; echo ${name} >> log`;

const checkedStep = (name: string) =>
  `${name}:\n  check: test -f ${name}.done\n  apply: '${working(name)}; touch ${name}.done'\n`;

async function fixture(files: Record<string, string>) {
  const fleet = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ntags: [dev]\ngrants: [apply]\n',
    ...files,
  });
  const scratch = makeScratchDirectory('agent-restore');
  const path = join(scratch, 'hub.db');
  const copy = join(scratch, 'copy.db');
  let trip: RoundTrip = await startRoundTrip(scratch, { drift: true, fleet });
  onTestFinished(async () => stopRoundTrip(trip));
  const file = (name: string) => join(scratch, 'home', name);
  return {
    backUp: () => trip.hub.database.run('VACUUM INTO ?', [copy]),
    confirmRestore: async () => {
      const mock = mockProcess({ argv: ['store', 'confirm-restore', '--database', path] });
      expect(await hubCommands.run({ process: mock }), mock.stderr.text).toBe(0);
      return mock.stderr.text;
    },
    file,
    fleet,
    log: () => readFileSync(file('log'), 'utf8').trim().split('\n'),
    path,
    /** Stops the Hub and the Agent and puts the copy in place, then gives how to start both again. */
    restore: async () => {
      const { pairing } = trip.hub;
      await stopRoundTrip(trip);
      for (const suffix of ['-wal', '-shm']) {
        rmSync(`${path}${suffix}`, { force: true });
      }
      copyFileSync(copy, path);
      return async () => {
        trip = await startRoundTrip(scratch, { drift: true, fleet, resume: pairing });
        return trip;
      };
    },
    start: async () => {
      const { database } = trip.hub;
      const runner = await trip.hub.serveProcedures();
      const request = { from: undefined, inputs: new Map<string, string>(), procedure: 'update' };
      const { digest } = await composeProcedure({ checkout: fleet, database }, request);
      const answer = await runner.start({ ...request, digest });
      if (answer.outcome !== 'started') {
        throw new Error(JSON.stringify(answer));
      }
      return answer.run;
    },
    trip,
  };
}

test('a copy made during a procedure that went on is held, and once confirmed runs nothing again', async () => {
  const { backUp, confirmRestore, file, log, path, restore, start, trip } = await fixture({
    'fleet/procedures/update.yaml': `stages:
  - {name: server, on: {node: node-a}, steps: [{name: backup, apply: '${working('backup')}'}]}
  - {name: finish, on: {tag: dev}, steps: [{name: migrate, apply: echo migrate >> log}]}
`,
  });
  const procedure = await start();
  await until(() => existsSync(file('backup.started')), 'the first stage works');
  await trip.agent.loop.idle();
  backUp();
  writeFileSync(file('backup.release'), '');
  const { database } = trip.hub;
  await until(
    () => procedureStore(database).get(procedure)?.state === 'completed',
    'the procedure completes',
  );
  expect(log()).toEqual(['backup', 'migrate']);

  const startAgain = await restore();
  expect(() => openDatabase(path)).toThrow(RestoreHoldError);
  expect(await confirmRestore()).toContain('Stopped update');

  const { agent, hub } = await startAgain();
  await hub.serveProcedures();
  agent.timers.fire('check-in');
  await agent.loop.idle();
  await agent.queue.idle();
  expect(procedureStore(hub.database).get(procedure)).toMatchObject({ state: 'stopped' });
  expect(log()).toEqual(['backup', 'migrate']);
  // The run of the copy ended since, so the Hub names it no longer once the Agent has said how.
  await until(() => runsToEnd(hub.database)(node).length === 0, 'the run of the copy settles');
}, 60_000);

test('an Agent at work while its Hub is restored ends its step and starts no other of the stopped procedure', async () => {
  const { backUp, confirmRestore, file, log, path, start, trip } = await fixture({
    'fleet/procedures/update.yaml': `stages:
  - name: server
    on: {node: node-a}
    steps: [{name: backup, apply: '${working('backup')}'}, {name: migrate, apply: echo migrate >> log}]
`,
  });
  const { agent, hub } = trip;
  const procedure = await start();
  await until(() => existsSync(file('backup.started')), 'the first step works');
  await agent.loop.idle();
  const run = runStore(hub.database).list(node)[0]!.run;
  backUp();
  const marks = () => hub.database.query('SELECT * FROM store_state').get();
  const atCopy = marks() as { trust_count: number };
  const nodeB = nodeIdentitySchema.parse('node-b');
  pairForTest(hub.database, nodeB, hub.now());
  await (await hub.serveProcedures()).stop();
  hub.pauseRequests(true);
  hub.cutConnection();
  // The Agent of this fixture cannot outlive its Hub. The served database differs from the copy only in
  // node-b and in its count, so with those of the copy it is what the operator put back.
  hub.database.run('DELETE FROM credential WHERE node = ?', [nodeB]);
  hub.database.run('UPDATE store_state SET trust_count = ?', [atCopy.trust_count]);
  expect(() => openDatabase(path)).toThrow(RestoreHoldError);
  expect(await confirmRestore()).toContain('Stopped update');

  writeFileSync(file('backup.release'), '');
  await until(() => agent.timers.has('retry'), 'a report goes unanswered');
  hub.resumeRequests();
  agent.timers.fire('retry');
  await until(() => hub.record(run).endedAt !== undefined, 'the run ends');
  expect(hub.record(run).operations.map(({ status }) => status)).toEqual(['completed', 'skipped']);
  expect(procedureStore(hub.database).get(procedure)).toMatchObject({ state: 'stopped' });
  expect(log()).toEqual(['backup']);
}, 60_000);

test('a copy made before an apply and a release that a Node is still owed is held, never opened as if nothing were owed', async () => {
  const { backUp, confirmRestore, path, restore, start, trip } = await fixture({
    'fleet/procedures/update.yaml':
      'stages: [{name: only, on: {node: node-a}, rollout: [{file: "~/listed"}]}]',
    'layers/base/files/listed': 'released',
    'layers/base/files/routine': 'routine',
  });
  const { database } = trip.hub;
  const cli = trip.hub.cli();
  const plan = await cli.plan();
  if (plan.outcome !== 'planned') {
    throw new Error(JSON.stringify(plan));
  }
  await trip.stopAgent();
  backUp();
  expect((await cli.apply(plan.digest)).outcome).toBe('not-pushed');
  const procedure = await start();
  await until(
    () => procedureStore(database).get(procedure)?.state === 'completed',
    'the last stage releases without the Node',
  );

  await restore();
  expect(() => openDatabase(path)).toThrow(RestoreHoldError);
  expect(await confirmRestore()).toContain('plan every Node again');
}, 60_000);

test('a Node that a restored copy says is behind gets nothing until the operator applies', async () => {
  const { backUp, confirmRestore, file, fleet, restore, trip } = await fixture({
    'layers/base/files/routine': 'routine',
  });
  const cli = trip.hub.cli();
  const plan = await cli.plan();
  if (plan.outcome !== 'planned') {
    throw new Error(JSON.stringify(plan));
  }
  await trip.stopAgent();
  expect((await cli.apply(plan.digest)).outcome).toBe('not-pushed');
  backUp();
  // The Node catches up, and then the folder changes with no apply.
  const agent = await trip.restartAgent();
  await until(() => existsSync(file('routine')), 'the Node catches up');
  await agent.queue.idle();
  await agent.loop.idle();
  writeFileSync(join(fleet, 'layers/base/files/routine'), 'edited and never applied');

  const startAgain = await restore();
  expect(await confirmRestore()).toContain('no longer behind: node-a');
  const restored = await startAgain();
  restored.agent.timers.fire('check-in');
  await restored.agent.loop.idle();
  await restored.stopFinisher();
  // The copy holds only the push that never reached the Agent.
  expect(runStore(restored.hub.database).list(node)).toHaveLength(1);
  expect(readFileSync(file('routine'), 'utf8')).toBe('routine');
}, 60_000);

test.each([
  ['opens without a hold', false],
  ['is held and then confirmed', true],
])(
  'a step cut off after a copy that %s has an unknown outcome there, and does not run again',
  async (_name, held) => {
    const { backUp, confirmRestore, file, log, path, restore, trip } = await fixture({
      'layers/base/scripts.yaml': checkedStep('a-first') + checkedStep('b-second'),
    });
    const cli = trip.hub.cli();
    const plan = await cli.plan();
    if (plan.outcome !== 'planned') {
      throw new Error(JSON.stringify(plan));
    }
    const applied = await cli.apply(plan.digest);
    if (applied.outcome !== 'pushed') {
      throw new Error(JSON.stringify(applied));
    }
    await until(() => existsSync(file('a-first.started')), 'the first step works');
    await trip.agent.loop.idle();
    backUp();
    writeFileSync(file('a-first.release'), '');
    await until(() => existsSync(file('b-second.started')), 'the second step works');
    await trip.agent.loop.idle();

    // The Agent dies during the second step, which stands half done: its state folder is kept as it
    // is now, and what the Agent writes while it stops is dropped.
    const state = join(dirname(path), 'agent');
    trip.hub.pauseRequests(true);
    trip.hub.cutConnection();
    cpSync(state, `${state}-died`, { recursive: true });
    writeFileSync(file('b-second.release'), '');
    await trip.stopAgent();
    rmSync(file('b-second.done'), { force: true });
    writeFileSync(file('log'), 'a-first\nb-second\n');
    renameSync(state, `${state}-left`);
    renameSync(`${state}-died`, state);
    trip.hub.resumeRequests();
    await trip.restartAgent();
    await until(() => trip.hub.record(applied.run).endedAt !== undefined, 'the run ends');
    const unknown = { neverRan: false, outcomeUnknown: true, status: 'failed' };
    expect(trip.hub.record(applied.run).operations[1]).toMatchObject(unknown);

    if (held) {
      pairForTest(trip.hub.database, nodeIdentitySchema.parse('node-b'), trip.hub.now());
    }
    const startAgain = await restore();
    if (held) {
      expect(() => openDatabase(path)).toThrow(RestoreHoldError);
      await confirmRestore();
    }
    const { agent, hub } = await startAgain();
    for (let checkIn = 0; checkIn < 3; checkIn += 1) {
      // Past the finisher's wait after a run.
      hub.advanceClock(3_600_000);
      agent.timers.fire('check-in');
      // oxlint-disable-next-line eslint/no-await-in-loop -- one check-in after another.
      await agent.loop.idle();
      // oxlint-disable-next-line eslint/no-await-in-loop -- one check-in after another.
      await agent.queue.idle();
    }
    expect(hub.record(applied.run).operations[1]).toMatchObject(unknown);
    expect(runStore(hub.database).list(node)).toHaveLength(1);
    expect(log()).toEqual(['a-first', 'b-second']);
  },
  60_000,
);
