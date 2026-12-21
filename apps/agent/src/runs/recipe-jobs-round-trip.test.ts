import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describePlan } from '@handspike/api/describe.js';
import type { ScriptedProgram } from '@handspike/engine/executor/scripted.js';
import { scriptedApt } from '@handspike/engine/packages/apt-fixture.js';
import { writeCheckout } from '@handspike/hub/src/apply/fixture.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { startRoundTrip, stopRoundTrip, until } from './round-trip-fixture.js';

// A recipe's job, scheduled by a scripted systemd, and the executable and package it waits for.
// One apply installs the package, writes the executable, then installs the schedule. The Hub fixed
// the wait before the run started.

const script = '#!/bin/sh\necho report\n';

const recipes = (home: string) => `recipes:
  report-tool:
    packages:
      curl: {manager: apt, name: curl}
    files:
      "~/bin/report": {content: "#!/bin/sh\\necho report\\n", mode: "0755"}
    expose:
      command: {value: "${home}/bin/report", requires: ["~/bin/report", curl]}
  nightly-report:
    inputs: [command]
    jobs:
      report:
        command: "\${command}"
        args: ["--nightly"]
        log: "~/logs/report.log"
        schedule: {at: ["02:30"]}
use:
  tool:
    recipe: report-tool
    compose:
      nightly: {recipe: nightly-report, with: {command: {ref: command}}}
`;

const ok = (stdout = '') => ({ code: 0, stderr: '', stdout });

/**
 * A systemd user manager for one timer. `show` answers from what `enable` and `disable` did, and
 * `onEnable` records what stood on the Node when the schedule was installed.
 */
function systemd(home: string, onEnable: () => void) {
  const state = { enabled: false };
  const folder = join(home, '.config/systemd/user');
  const program: ScriptedProgram = (args) => {
    if (args.includes('--property=Version')) {
      return ok('Version=255\n');
    }
    const verb = args.find((arg) => arg !== '--user');
    if (verb === 'show') {
      const unit = args.at(-1)!;
      return state.enabled
        ? ok(
            `LoadState=loaded\nFragmentPath=${folder}/${unit}\nActiveState=${unit.endsWith('.timer') ? 'active' : 'inactive'}\nUnitFileState=enabled\nNeedDaemonReload=no\nDropInPaths=\n`,
          )
        : ok('LoadState=not-found\nActiveState=inactive\n');
    }
    if (verb === 'enable') {
      state.enabled = true;
      onEnable();
    }
    if (verb === 'disable') {
      state.enabled = false;
    }
    return ok();
  };
  return { program, state };
}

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
  const scratch = makeScratchDirectory('agent-recipe-jobs');
  const home = join(scratch, 'home');
  const executable = join(home, 'bin/report');
  const installed = join(scratch, 'curl-installed');
  const apt = scriptedApt();
  apt.state.index.set('curl', '8.14.1');
  prepare(apt);
  const aptGet = apt.programs['/usr/bin/sudo'];
  // What stood on the Node when the timer was enabled.
  const atInstall = { curl: false, executable: false };
  const timers = systemd(home, () => {
    atInstall.curl = existsSync(installed);
    atInstall.executable = existsSync(executable);
  });
  const fleet = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ngrants: [apply]',
    'layers/base/packages.yaml': 'inventory: false\napt: {elevation: user}\n',
    'layers/base/recipes.yaml': recipes(home),
  });
  const trip = await startRoundTrip(scratch, {
    drift: true,
    fleet,
    programs: {
      ...apt.programs,
      '/bin/bash': bash,
      '/usr/bin/id': (args) => ok(args[0] === '-un' ? 'user\n' : '501\n'),
      '/usr/bin/perl': () => ok('UTC'),
      // The marker stands for what the install left on the Node.
      '/usr/bin/sudo': (args, options) => {
        const result = aptGet?.(args, options);
        if (args.includes('install') && result?.code === 0) {
          writeFileSync(installed, 'curl\n');
        }
        return result;
      },
      '/usr/bin/systemctl': timers.program,
      '/usr/bin/uname': () => ok('Linux\n'),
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
  return { apply, apt, atInstall, executable, plan, timers: timers.state };
}

const curl = 'packages.item:apt:curl';
const file = 'files.file:~/bin/report';
const job = 'jobs.schedule:report';

test('one apply writes the executable, installs the package, then installs the schedule', async () => {
  const trip = await node();
  const first = await trip.plan();
  expect(first.plan.run.map(({ operation }) => [operation.id, operation.requires])).toEqual([
    [file, []],
    [curl, []],
    [job, [file, curl]],
  ]);
  const text = describePlan(first.plan).join('\n');
  expect(text).toContain(
    '    waits for file ~/bin/report through recipes.report-tool.expose.command',
  );
  expect(text).toContain(
    '    waits for package apt:curl through recipes.report-tool.expose.command',
  );
  const ran = await trip.apply();
  expect(ran[curl]?.status).toBe('completed');
  expect(ran[file]?.status).toBe('completed');
  expect(ran[job]?.status).toBe('completed');
  // Both stood on the Node before the schedule was enabled.
  expect(trip.atInstall).toEqual({ curl: true, executable: true });
  expect(trip.timers.enabled).toBe(true);
  expect(readFileSync(trip.executable, 'utf8')).toBe(script);
  expect(statSync(trip.executable).mode & 0o777).toBe(0o755);
  // A settled Node plans nothing to change, and a second apply does no work.
  const again = await trip.plan();
  expect(again.plan.run).toEqual([]);
  expect(again.plan.held).toEqual([]);
}, 30000);

test('a failed install leaves no schedule installed and says which package failed', async () => {
  const trip = await node((apt) =>
    apt.state.fail.set('sudo apt-get install --no-remove curl', {
      code: 100,
      stderr: 'E: Unable to locate package curl',
      stdout: '',
    }),
  );
  const ran = await trip.apply();
  expect(ran[curl]?.status).toBe('failed');
  expect(ran[job]).toEqual({ detail: `requires ${curl}, which failed`, status: 'skipped' });
  expect(trip.timers.enabled).toBe(false);
}, 30000);
