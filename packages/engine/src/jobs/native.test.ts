import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { programHost } from '../executor/contract-suite.js';
import { readText } from '../executor/executor.js';
import { localExecutor } from '../executor/local.js';
import { childPath } from '../executor/path.js';
import { scriptedExecutor } from '../executor/scripted.js';
import { operation } from '../formula/formula.js';
import { runOperations } from '../formula/run.js';
import { builtInFormulas } from '../formulas/index.js';
import { jobFormula } from '../formulas/jobs.js';
import { changeJob, evidenceFiles, readJobs } from './native.js';
import { jobInput } from './schema.js';

const sync = jobInput.parse({
  name: 'sync',
  system: false,
  job: {
    catchUp: false,
    availability: 'session',
    command: '/bin/echo',
    args: ['hello'],
    log: '~/sync.log',
    schedule: { everyMinutes: 5 },
  },
});

const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });

function mac() {
  const home = makeScratchDirectory('native');
  const state = {
    path: '',
    zone: 'America/Los_Angeles',
    fail: false,
    busy: false,
    /** Runs after each idle check, so a test can let a start slip in between two of them. */
    afterIdleCheck: () => {},
    refuseBootout: false,
    /** launchctl's exits while it unloads a job: bootout's, then each print's until the job is gone. */
    unloading: undefined as { bootout: number; prints: number[] } | undefined,
    prints: undefined as number[] | undefined,
    refuseBootstrap: false,
  };
  const executor = scriptedExecutor(home, {
    '/usr/bin/uname': () => ok('Darwin\n'),
    '/usr/bin/id': ([flag]) => ok(flag === '-u' ? '501\n' : 'user\n'),
    '/usr/bin/perl': ([, script]) => {
      if (script?.includes('print current_zone')) {
        return ok(state.zone);
      }
      const code = state.busy ? 2 : 0;
      state.afterIdleCheck();
      return { ...ok(), code };
    },
    '/bin/launchctl': ([verb, target, path]) => {
      if (verb === 'bootstrap') {
        if (state.refuseBootstrap) {
          return { ...ok(), code: 5 };
        }
        expect(target).toBe('gui/501');
        state.path = path!;
      }
      if (verb === 'bootout') {
        if (state.refuseBootout) {
          return { ...ok(), code: 5 };
        }
        if (state.unloading) {
          state.prints = state.unloading.prints;
          return { ...ok(), code: state.unloading.bootout };
        }
        state.path = '';
      }
      if (verb === 'print' && target !== 'gui/501') {
        if (state.fail) {
          return { ...ok(), code: 1 };
        }
        if (state.prints) {
          const code = state.prints.shift();
          if (code === undefined) {
            state.path = '';
            state.prints = undefined;
          } else if (code !== 0) {
            return { ...ok(), code };
          }
        }
        const installation = state.path.split('.').at(-2)!;
        return state.path && target?.endsWith(installation)
          ? ok(
              `path = ${state.path}\narguments = {\n/usr/bin/perl\n${home}/.local/state/handspike/jobs/${installation}/runner.pl\n}\n`,
            )
          : { ...ok(), code: 113 };
      }
      return ok();
    },
  });
  return { executor, state };
}

test('registration is observed independently of the runner and its last result', async () => {
  const { executor, state } = mac();
  expect(await readJobs(executor)).toEqual([]);
  expect(executor.calls).toEqual([]);
  await changeJob(executor, sync);
  const rows = await readJobs(executor);
  expect(rows).toMatchObject([
    { name: 'sync', registered: true, system: false, schedule: { everyMinutes: 5 } },
  ]);
  const folder = childPath(executor.home, `.local/state/handspike/jobs/${rows[0]!.installation}`);
  expect(await readText(executor, childPath(folder, 'enabled'))).toBe(rows[0]!.installedAt);
  const evidence = childPath(folder, 'events.jsonl');
  expect(await evidenceFiles(executor)).toEqual([evidence]);
  await executor.writeFile(evidence, '{"event":"failed"}\n', 0o600);
  expect(await readJobs(executor)).toEqual(rows);
  state.fail = true;
  await expect(readJobs(executor)).rejects.toThrow(/inspect/);
  state.fail = false;
  state.path = '';
  expect(await readJobs(executor)).toMatchObject([{ registered: false }]);
});

const hourly = jobInput.parse({
  ...sync,
  job: { ...sync.job, schedule: { everyMinutes: 60 } },
});

test('a change to a running job fails and leaves the old schedule as it was', async () => {
  const { executor, state } = mac();
  await changeJob(executor, sync);
  const before = await readJobs(executor);
  const path = state.path;
  state.busy = true;
  await expect(changeJob(executor, hourly)).rejects.toThrow(/active/);
  expect(before).toMatchObject([{ enabled: true, registered: true }]);
  expect(await readJobs(executor)).toEqual(before);
  expect(state.path).toBe(path);
  state.busy = false;
  await changeJob(executor, hourly);
  expect(state.path).not.toBe(path);
  expect(await executor.stat(path)).toBeNull();
  expect(await readJobs(executor)).toMatchObject([
    { enabled: true, registered: true, schedule: { everyMinutes: 60 } },
  ]);
});

test('a job that starts while its change begins gets its old schedule back', async () => {
  const { executor, state } = mac();
  await changeJob(executor, sync);
  const before = await readJobs(executor);
  state.afterIdleCheck = () => {
    state.busy = true;
  };
  await expect(changeJob(executor, hourly)).rejects.toThrow(/active/);
  expect(await readJobs(executor)).toEqual(before);
});

test('a schedule the system refuses to unregister is turned on again', async () => {
  const { executor, state } = mac();
  await changeJob(executor, sync);
  const before = await readJobs(executor);
  state.refuseBootout = true;
  await expect(changeJob(executor, hourly)).rejects.toThrow(/launchctl/);
  expect(await readJobs(executor)).toEqual(before);
});

test('a change waits for launchd when it is already unloading the old schedule', async () => {
  const { executor, state } = mac();
  await changeJob(executor, sync);
  state.unloading = { bootout: 36, prints: [0] };
  await changeJob(executor, hourly);
  expect(await readJobs(executor)).toMatchObject([
    { enabled: true, registered: true, schedule: { everyMinutes: 60 } },
  ]);
});

test('a schedule launchd is unloading is not turned on again when its state cannot be read', async () => {
  const { executor, state } = mac();
  await changeJob(executor, sync);
  state.unloading = { bootout: 0, prints: [0, 1, 0] };
  await expect(changeJob(executor, hourly)).rejects.toThrow(/launchd/);
  expect(await readJobs(executor)).toMatchObject([{ enabled: false, registered: false }]);
});

test('a change that fails after the old schedule is gone leaves the new job on record with no schedule', async () => {
  const { executor, state } = mac();
  await changeJob(executor, sync);
  state.refuseBootstrap = true;
  await expect(changeJob(executor, hourly)).rejects.toThrow(/launchctl/);
  expect(state.path).toBe('');
  expect(await readJobs(executor)).toMatchObject([
    { enabled: false, registered: false, schedule: { everyMinutes: 60 } },
  ]);
  state.refuseBootstrap = false;
  await changeJob(executor, hourly);
  expect(await readJobs(executor)).toMatchObject([{ enabled: true, registered: true }]);
});

test('a removal prevents starts, allows an active command to finish, and keeps its evidence', async () => {
  const { executor, state } = mac();
  await changeJob(executor, sync);
  const [evidence] = await evidenceFiles(executor);
  const [row] = await readJobs(executor);
  const path = state.path;
  const enabled = childPath(
    executor.home,
    `.local/state/handspike/jobs/${row!.installation}/enabled`,
  );
  const removal = { ...sync, job: null };
  state.busy = true;
  await expect(changeJob(executor, removal)).rejects.toThrow(/active/);
  expect(await executor.stat(enabled)).toBeNull();
  expect(state.path).toBe(path);
  expect(await readJobs(executor)).toMatchObject([{ enabled: false, registered: false }]);
  state.busy = false;
  await executor.writeFile(evidence!, 'completed', 0o600);
  await changeJob(executor, removal);
  expect(state.path).toBe('');
  expect(await executor.stat(path)).toBeNull();
  expect(await readJobs(executor)).toEqual([]);
  expect(await readText(executor, evidence!)).toBe('completed');
});

test('a replaced scheduler definition is drift, stops a change untouched, and is left in place on withdrawal', async () => {
  const { executor, state } = mac();
  await changeJob(executor, sync);
  await executor.writeFile(state.path, 'unrelated', 0o644);
  expect(await readJobs(executor)).toMatchObject([{ enabled: true, registered: false }]);
  await expect(changeJob(executor, hourly)).rejects.toThrow(/definition/);
  expect(await readJobs(executor)).toMatchObject([{ enabled: true, registered: false }]);
  await expect(changeJob(executor, { ...sync, job: null })).rejects.toThrow(/definition/);
  expect(await readText(executor, state.path)).toBe('unrelated');
});

test('only an approved unattended job can ask for a system folder and it must resolve the account first', async () => {
  const home = makeScratchDirectory('unattended');
  const input = jobInput.parse({
    ...sync,
    system: true,
    job: { ...sync.job, availability: 'unattended', account: 'root', log: '/var/log/sync.log' },
  });
  let root = false;
  const executor = scriptedExecutor(home, {
    '/usr/bin/uname': () => ok('Linux'),
    '/usr/bin/id': ([flag, user]) =>
      user === 'root'
        ? root
          ? ok('0')
          : { ...ok(), code: 1 }
        : ok(flag === '-u' ? '501' : 'user'),
    '/usr/bin/systemctl': () => ok('LoadState=not-found\nActiveState=inactive\n'),
    '/usr/bin/sudo': () => ({ ...ok(), code: 1 }),
    stat: () => ok('root'),
  });
  await expect(changeJob(executor, input)).rejects.toThrow('needs sudo');
  // It read sudo's rules and ran nothing else.
  expect(executor.calls).toEqual([['/usr/bin/sudo', '-k', '-n', '-ll']]);
  const authorized = { ...executor, sudoAuthorized: true };
  await expect(changeJob(authorized, input)).rejects.toThrow(/id/);
  expect(executor.calls.filter(([name]) => name === '/usr/bin/sudo')).toHaveLength(1);
  root = true;
  await expect(changeJob(authorized, input)).rejects.toThrow(/folder|mkdir/);
});

test('a failed registration leaves a repairable job with no enabled schedule', async () => {
  const { executor, state } = mac();
  state.refuseBootstrap = true;
  await expect(changeJob(executor, sync)).rejects.toThrow(/launchctl/);
  expect(await readJobs(executor)).toMatchObject([
    { name: 'sync', enabled: false, registered: false },
  ]);
});

test('a system removal verifies without querying an unrelated broken session', async () => {
  const { executor, state } = mac();
  await changeJob(executor, sync);
  state.fail = true;
  const results = await runOperations(
    {
      executor: { ...executor, sudoAuthorized: true },
      backupDir: childPath(executor.home, 'backup'),
      formulas: builtInFormulas,
      secrets: [],
      starting: async () => {},
      ended: () => {},
    },
    [operation(jobFormula, { name: 'report', job: null, system: true })],
  );
  expect(results).toMatchObject([{ status: 'completed' }]);
});

test('capture carries the activation clock and complete changes even without occurrences', async () => {
  const { executor } = mac();
  await changeJob(executor, sync);
  const [row] = await readJobs(executor);
  const since = row!.installedAt;
  const initial = { zone: 'America/Los_Angeles', since };
  expect(row).toMatchObject({ zones: [initial] });
  const zones = childPath(executor.home, `.local/state/handspike/jobs/${row!.installation}/zones`);
  const change = Math.floor(Date.parse(since) / 60000) * 60 + 60;
  const content = await readText(executor, zones);
  await executor.writeFile(zones, `${content}${change} UTC\n${change + 60} Asia/`, 0o600);
  expect(await readJobs(executor)).toMatchObject([
    { zones: [initial, { since: new Date(change * 1000).toISOString(), zone: 'UTC' }] },
  ]);
  await executor.writeFile(zones, `${content}${change} UTC\n${change} Europe/London\n`, 0o600);
  await expect(readJobs(executor)).rejects.toThrow();
  await executor.unlink(zones);
  await expect(readJobs(executor)).rejects.toThrow();
});

test('a Node without a readable named zone keeps its existing schedule', async () => {
  const { executor, state } = mac();
  await changeJob(executor, sync);
  const before = await readJobs(executor);
  state.zone = '';
  await expect(changeJob(executor, sync)).rejects.toThrow();
  expect(await readJobs(executor)).toEqual(before);
});

test('an Agent-only TZ cannot enable a job when the scheduler has no named Node clock', async () => {
  const { executor } = mac();
  const real = localExecutor(programHost(executor.home), new AbortController().signal);
  const install = {
    ...executor,
    run: async (program: string, args: readonly string[]) => {
      if (program === '/usr/bin/perl') {
        return real.run(
          program,
          ['-e', `BEGIN { *CORE::GLOBAL::readlink = sub { undef }; }\n${args[1]}`],
          { env: { TZ: 'Europe/Berlin' } },
        );
      }
      return executor.run(program, args);
    },
  };
  await expect(changeJob(install, sync)).rejects.toThrow(/named time zone/);
  expect(await readJobs(executor)).toEqual([]);
});
