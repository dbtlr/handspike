import { chmodSync, cpSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Formula } from '@handspike/engine/formula/formula.js';
import { builtInFormulas } from '@handspike/engine/formulas/index.js';
import { procedureStep } from '@handspike/engine/formulas/procedures.js';
import { writeCheckout } from '@handspike/hub/src/apply/fixture.js';
import { attemptToContinue, stepsInPlace } from '@handspike/hub/src/database/attempts.js';
import { procedureStore } from '@handspike/hub/src/database/procedures.js';
import type { ProcedureRunIdentity } from '@handspike/hub/src/database/procedures.js';
import { composeProcedure } from '@handspike/hub/src/procedures/plan.js';
import { rollbackStatus } from '@handspike/hub/src/procedures/rollback-status.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { startRoundTrip, stopRoundTrip, until } from './round-trip-fixture.js';

// A rollback between the real Hub and the real Agent: docs/procedures.md, "When a failed step rolls
// back", on one Node with real Bash in a scratch home.

async function fixture(text: string, sudo?: string, formulas?: ReadonlyMap<string, Formula>) {
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
    'fleet/procedures/update.yaml': text,
  });
  const scratch = makeScratchDirectory('agent-rollback');
  const trip = await startRoundTrip(scratch, {
    fleet: checkout,
    sudo,
    ...(formulas && { formulas }),
  });
  onTestFinished(async () => stopRoundTrip(trip));
  const { hub } = trip;
  const { database } = hub;
  const runner = await hub.serveProcedures(() => 0);
  const store = procedureStore(database);
  const file = (name: string) => join(trip.agent.home, name);
  return {
    database,
    exists: (name: string) => existsSync(file(name)),
    file,
    hub,
    /** Waits until the rollback that the failed step of `run` starts has ended. */
    rolledBack: async (run: ProcedureRunIdentity) => {
      await until(() => {
        const rollback = store.rollbackUnder(run);
        return rollback !== undefined && rollback.state !== 'running';
      }, 'the rollback ends');
      await trip.agent.queue.idle();
      await trip.agent.loop.idle();
      return rollbackStatus(database, store.rollbackUnder(run)!);
    },
    scratch,
    start: async (): Promise<ProcedureRunIdentity> => {
      const inputs = new Map([['version', '2.4.0']]);
      const request = { from: undefined, inputs, procedure: 'update' };
      const { digest } = await composeProcedure({ checkout, database }, request);
      const answer = await runner.start({ ...request, digest });
      if (answer.outcome !== 'started') {
        throw new Error(JSON.stringify(answer));
      }
      return answer.run;
    },
    trip,
  };
}

const downsOf = ({
  stages,
}: Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>['rolledBack']>>) =>
  stages.flatMap(({ name, nodes }) =>
    nodes.flatMap(({ downs }) => downs.map((down) => `${name} ${down.name} ${down.status}`)),
  );

test('a failed second stage rolls back on the Node, and what the applies made is gone', async () => {
  const { database, exists, file, rolledBack, start } = await fixture(`inputs: [version]
stages:
  - name: server
    on: {node: node-a}
    steps:
      - {name: note, apply: touch note}
      - name: install
        inputs: {VERSION: "\${version}"}
        outputs: [place]
        check: |
          test -f "installed-$VERSION" || exit 1
          printf '%s' "$HOME/installed-$VERSION" > "$HANDSPIKE_OUTPUTS/place"
        apply: touch "installed-$VERSION"
        down: echo install >> downs; rm "$place"
      - name: window
        inputs: {PLACE: {step: install, output: place}}
        apply: echo "$PLACE" > window
        down: echo window >> downs; test "$(cat window)" = "$PLACE" && rm window
  - name: clients
    on: {node: node-a}
    steps:
      - {name: start, apply: touch started, down: echo start >> downs; rm started}
      - {name: broken, apply: touch half; exit 1, down: echo broken >> downs; rm half}
`);
  const run = await start();
  const status = await rolledBack(run);
  expect(downsOf(status)).toEqual([
    'clients broken rolled-back',
    'clients start rolled-back',
    'server window rolled-back',
    'server install rolled-back',
    'server note left-in-place',
  ]);
  expect(status.state).toBe('completed');
  expect(readFileSync(file('downs'), 'utf8')).toBe('broken\nstart\nwindow\ninstall\n');
  expect(['half', 'started', 'window', 'installed-2.4.0'].filter(exists)).toEqual([]);
  expect(exists('note')).toBe(true);
  expect(attemptToContinue(database, 'update')).toBeUndefined();
}, 30_000);

test('a down that the Agent’s restart interrupts leaves the rollback stopped with its outcome unknown', async () => {
  const { database, exists, file, hub, rolledBack, scratch, start, trip } =
    await fixture(`inputs: [version]
stages:
  - name: server
    on: {node: node-a}
    steps:
      - {name: first, apply: touch first, down: rm first}
      - name: second
        apply: touch second
        down: 'touch down.started; until test -f down.release; do sleep 0.02; done; rm second'
      - {name: broken, apply: exit 1}
`);
  const run = await start();
  await until(() => exists('down.started'), 'the down works');
  await trip.agent.loop.idle();
  // The Agent dies while the down works: its state folder stays as it was, and the Hub hears nothing
  // after it. The down itself goes on to its end, as a program can that outlives it.
  hub.pauseRequests(true);
  hub.cutConnection();
  cpSync(join(scratch, 'agent'), join(scratch, 'crashed'), { recursive: true });
  writeFileSync(file('down.release'), '');
  await trip.stopAgent();
  renameSync(join(scratch, 'agent'), join(scratch, 'lost'));
  renameSync(join(scratch, 'crashed'), join(scratch, 'agent'));
  hub.resumeRequests();
  await trip.restartAgent();
  const status = await rolledBack(run);
  expect(status.state).toBe('stopped');
  expect(status.reason).toMatch(
    /outcome of the down of second on node-a is unknown: The Agent stopped.*Check node-a/u,
  );
  expect(status.stages[0]?.nodes[0]?.outcome).toBe('unknown');
  expect(downsOf(status)).toEqual([
    'server second interrupted',
    'server first skipped',
    'server broken left-in-place',
  ]);
  // The down of the step above never ran, and nothing runs either again.
  trip.agent.timers.fire('check-in');
  await trip.agent.loop.idle();
  await trip.agent.queue.idle();
  expect(exists('first')).toBe(true);
  expect(trip.agent.calls).not.toContain('run');
  expect(stepsInPlace(database, run).map(({ step, unknown }) => [step, unknown])).toEqual([
    ['first', undefined],
    ['second', 'down'],
    ['broken', undefined],
  ]);
  expect(attemptToContinue(database, 'update')).toBe(run);
}, 30_000);

// Stands for sudo on a Node with full passwordless sudo. It runs what it is given as the account of
// the test. With `escapes`, a script it starts goes on after the launcher says it may still run.
function scriptedSudo(escapes: boolean): string {
  const path = join(makeScratchDirectory('scripted-sudo'), 'sudo');
  writeFileSync(
    path,
    `#!/bin/bash
case " $* " in *' -ll '*)
  printf '\\nSudoers entry:\\n    RunAsUsers: ALL\\n    Options: !authenticate\\n    Commands:\\n\\tALL\\n'
  exit 0;;
esac
while [ "$1" != -- ]; do shift; done
shift
case " $* " in *' -n -c '*) exec "$@";; esac
${
  escapes
    ? `input=$(/usr/bin/tr '\\0' '\\n')
(cd "$HOME"; sleep 1; echo new > data) </dev/null >/dev/null 2>&1 &
exit 194`
    : 'exec "$@"'
}
`,
  );
  chmodSync(path, 0o700);
  return path;
}

const slowRoot = `inputs: [version]
stages:
  - name: server
    on: {node: node-a}
    steps:
      - name: migrate
        elevation: root
        changeTimeoutSeconds: 1
        apply: echo half > data; sleep 3; echo new > data
        down: echo old > data; echo down >> downs
`;

test('a root step past its limit has stopped before its rollback runs', async () => {
  const { exists, file, rolledBack, start } = await fixture(slowRoot, scriptedSudo(false));
  const status = await rolledBack(await start());
  expect(downsOf(status)).toEqual(['server migrate rolled-back']);
  expect(exists('downs')).toBe(true);
  await Bun.sleep(3000);
  expect(readFileSync(file('data'), 'utf8')).toBe('old\n');
}, 30_000);

test('a root step that may still run past its limit starts no rollback', async () => {
  const { database, exists, start } = await fixture(slowRoot, scriptedSudo(true));
  const run = await start();
  const store = procedureStore(database);
  await until(() => store.get(run)?.state === 'stopped', 'the procedure stops');
  expect(store.get(run)?.reason).toMatch(
    /outcome of action migrate on node-a is unknown: apply reached its limit of 1 s.*may still run.*Check node-a/u,
  );
  expect(store.rollbackUnder(run)).toBeUndefined();
  expect(exists('downs')).toBe(false);
  expect(stepsInPlace(database, run)).toMatchObject([{ step: 'migrate', unknown: 'apply' }]);
}, 30_000);

// The built-in formulas, with the outer limit of a procedure step's launcher passing first, as it can
// behind a slow sudo.
const stepFormula = builtInFormulas.get(procedureStep.name)!;
const cutLaunchers = new Map(builtInFormulas).set(procedureStep.name, {
  ...stepFormula,
  apply: async (ctx, ...rest) => {
    const { executor } = ctx;
    const run: typeof executor.run = async (program, args, options) =>
      executor.run(program, args, {
        ...options,
        ...(args.at(-1)?.startsWith('echo half') && !args.includes('-n') && { timeoutMs: 1000 }),
      });
    return stepFormula.apply({ ...ctx, executor: { ...executor, run } }, ...rest);
  },
});

test.each(['user', 'root'])(
  'a %s step whose launcher the outer limit ended starts no rollback and no other step',
  async (elevation) => {
    const { database, exists, start } = await fixture(
      `inputs: [version]
stages:
  - name: server
    on: {node: node-a}
    steps:
      - name: migrate
        elevation: ${elevation}
        apply: echo half > data; sleep 20
        down: echo down >> downs
      - {name: next, apply: touch next}
`,
      scriptedSudo(false),
      cutLaunchers,
    );
    const run = await start();
    const store = procedureStore(database);
    await until(() => store.get(run)?.state === 'stopped', 'the procedure stops');
    expect(store.get(run)?.reason).toMatch(
      /outcome of action migrate on node-a is unknown: .*may still run.*Check node-a/u,
    );
    expect(store.rollbackUnder(run)).toBeUndefined();
    expect(['downs', 'next'].filter(exists)).toEqual([]);
  },
  30_000,
);

test('a user step whose launcher was killed starts no rollback', async () => {
  const { database, exists, start } = await fixture(`inputs: [version]
stages:
  - name: server
    on: {node: node-a}
    steps:
      - name: migrate
        apply: echo half > data; kill -9 $PPID; sleep 1; echo new > data
        down: echo old > data; echo down >> downs
`);
  const run = await start();
  const store = procedureStore(database);
  await until(() => store.get(run)?.state === 'stopped', 'the procedure stops');
  expect(store.get(run)?.reason).toMatch(
    /outcome of action migrate on node-a is unknown: apply was cut off.*may still run.*Check node-a/u,
  );
  expect(store.rollbackUnder(run)).toBeUndefined();
  expect(exists('downs')).toBe(false);
}, 30_000);

test('a step whose apply does not parse is not in place, and its down does not run', async () => {
  const { exists, rolledBack, start } = await fixture(`inputs: [version]
stages:
  - name: server
    on: {node: node-a}
    steps:
      - {name: install, apply: touch installed, down: rm installed}
      - name: migrate
        apply: |
          touch migrated
          if test -f migrated; then echo done
        down: touch restored
`);
  const status = await rolledBack(await start());
  expect(downsOf(status)).toEqual(['server install rolled-back']);
  expect(status.state).toBe('completed');
  expect(['installed', 'migrated', 'restored'].filter(exists)).toEqual([]);
}, 30_000);

test('a step that a missing output kept from starting is not in place, and the steps above it roll back', async () => {
  const { exists, rolledBack, start } = await fixture(`inputs: [version]
stages:
  - name: server
    on: {node: node-a}
    steps:
      - {name: install, outputs: [place], check: test -f installed || exit 1, apply: touch installed, down: rm installed}
      - {name: window, inputs: {PLACE: {step: install, output: place}}, apply: touch window, down: rm window}
`);
  const status = await rolledBack(await start());
  expect(downsOf(status)).toEqual(['server install rolled-back']);
  expect(status.state).toBe('completed');
  expect(exists('installed')).toBe(false);
}, 30_000);
