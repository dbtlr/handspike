import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describePlan } from '@handspike/api/describe.js';
import type { ScriptedProgram } from '@handspike/engine/executor/scripted.js';
import { scriptedApt } from '@handspike/engine/packages/apt-fixture.js';
import { writeCheckout } from '@handspike/hub/src/apply/fixture.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { startRoundTrip, stopRoundTrip, until } from './round-trip-fixture.js';

// A recipe's package, installed by a scripted apt, and a step that waits for it. One apply
// installs the package and then runs the step. The Hub fixed the wait before the run started.

// The step's own program is real Bash. Its apply fails unless apt has already installed the
// package, so a step that ran first would fail.
const recipes = (installed: string, applied = 'echo "$TOOLS" > web-started') => `recipes:
  tools:
    packages:
      curl: {manager: apt, name: curl}
    expose:
      ready: {value: ok, requires: [curl]}
  service:
    inputs: [tools]
    steps:
      start:
        inputs: {TOOLS: "\${tools}"}
        check: 'test -f web-started'
        apply: 'test -f ${installed} && ${applied}'
use:
  tools: {recipe: tools}
  web: {recipe: service, with: {tools: {ref: tools.ready}}}
`;

/** Real Bash, which the scripted executor otherwise cannot start. */
const bash: ScriptedProgram = (args, options) => {
  const ran = Bun.spawnSync(['/bin/bash', ...args], {
    ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
    env: { PATH: '/usr/bin:/bin', ...options?.env },
    stdin: new TextEncoder().encode(options?.input ?? ''),
  });
  return { code: ran.exitCode ?? 1, stderr: ran.stderr.toString(), stdout: ran.stdout.toString() };
};

async function node(prepare: (apt: ReturnType<typeof scriptedApt>) => void = () => {}) {
  const scratch = makeScratchDirectory('agent-recipe-packages');
  const installed = join(scratch, 'curl-installed');
  const apt = scriptedApt();
  apt.state.index.set('curl', '8.14.1');
  prepare(apt);
  const aptGet = apt.programs['/usr/bin/sudo'];
  const fleet = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ngrants: [apply]',
    'layers/base/packages.yaml': 'inventory: false\napt: {elevation: user}\n',
    'layers/base/recipes.yaml': recipes(installed),
  });
  const trip = await startRoundTrip(scratch, {
    drift: true,
    fleet,
    programs: {
      ...apt.programs,
      '/bin/bash': bash,
      // The marker stands for what the install left on the Node.
      '/usr/bin/sudo': (args, options) => {
        const result = aptGet?.(args, options);
        if (args.includes('install') && result?.code === 0) {
          writeFileSync(installed, 'curl\n');
        }
        return result;
      },
    },
  });
  onTestFinished(async () => stopRoundTrip(trip));
  const cli = trip.hub.cli();
  const plan = async () => {
    const answer = await cli.plan();
    if (answer.outcome !== 'planned') {
      throw new Error(JSON.stringify(answer.refusal));
    }
    return answer;
  };
  const apply = async () => {
    const answer = await cli.apply((await plan()).digest);
    if (answer.outcome !== 'pushed') {
      throw new Error(JSON.stringify(answer));
    }
    await until(() => trip.hub.record(answer.run).endedAt !== undefined, 'the Hub records the run');
    await trip.agent.queue.idle();
    await trip.agent.loop.idle();
    return Object.fromEntries(
      trip.hub
        .record(answer.run)
        .operations.map(({ id, status, detail }) => [id, { detail, status }]),
    );
  };
  const rewrite = (applied: string) =>
    Bun.write(join(fleet, 'layers/base/recipes.yaml'), recipes(installed, applied));
  return { apply, apt, fleet, home: trip.agent.home, plan, rewrite };
}

const curl = 'packages.item:apt:curl';
const web = 'scripts.step:web.start';

test('one apply installs the package, then runs the step that waits for it', async () => {
  const trip = await node();
  const first = await trip.plan();
  // The plan lists scripts ahead of packages. The requirement makes the step wait.
  expect(first.plan.run.map(({ operation }) => [operation.id, operation.requires])).toEqual([
    [web, [curl]],
    [curl, []],
  ]);
  expect(describePlan(first.plan).join('\n')).toContain(
    '    waits for package apt:curl through recipes.tools.expose.ready › use.web.with.tools',
  );
  const ran = await trip.apply();
  expect(ran[curl]?.status).toBe('completed');
  expect(ran[web]?.status).toBe('completed');
  expect(trip.apt.state.packages.get('curl')?.status).toBe('installed');
  expect(readFileSync(join(trip.home, 'web-started'), 'utf8')).toBe('ok\n');
  // A settled Node plans nothing to change.
  const again = await trip.plan();
  expect(again.plan.run).toEqual([]);
  expect(again.plan.held).toEqual([]);
}, 30000);

test('with the package installed, a changed step runs alone and apt changes nothing', async () => {
  const trip = await node();
  await trip.apply();
  trip.apt.changesSince();
  await trip.rewrite('echo "$TOOLS again" > web-started');
  const next = await trip.plan();
  expect(next.plan.run.map(({ operation }) => [operation.id, operation.requires])).toEqual([
    [web, []],
  ]);
  const ran = await trip.apply();
  expect(Object.keys(ran)).toEqual([web]);
  expect(ran[web]?.status).toBe('completed');
  expect(trip.apt.changesSince()).toEqual([]);
}, 30000);

test('a failed install skips the step and says which package failed', async () => {
  const trip = await node((apt) =>
    apt.state.fail.set('sudo apt-get install --no-remove curl', {
      code: 100,
      stderr: 'E: Unable to locate package curl',
      stdout: '',
    }),
  );
  const ran = await trip.apply();
  expect(ran[curl]?.status).toBe('failed');
  expect(ran[web]).toEqual({ detail: `requires ${curl}, which failed`, status: 'skipped' });
  expect(existsSync(join(trip.home, 'web-started'))).toBe(false);
}, 30000);
