import { newRunIdentity } from '@handspike/api/identity.js';
import type { JsonValue } from '@handspike/api/json.js';
import { OutcomeUnknownError } from '@handspike/engine/executor/bounded.js';
import { scriptedExecutor } from '@handspike/engine/executor/scripted.js';
import { builtInFormulas } from '@handspike/engine/formulas/index.js';
import { packageFormula } from '@handspike/engine/formulas/packages.js';
import {
  appliedPolicy,
  policyId,
  updateFormula,
  updatePolicy,
} from '@handspike/engine/formulas/updates.js';
import { scriptedApt } from '@handspike/engine/packages/apt-fixture.js';
import { scriptedMise } from '@handspike/engine/packages/mise-fixture.js';
import { expect, test, onTestFinished } from 'vite-plus/test';

import { openKeptStore } from '../state/kept.js';
import { openLocalLog } from '../state/log.js';
import { makeScratchState } from '../state/scratch-state.js';
import { agentActivity } from './activity.js';
import { settleRunsAtStart } from './at-start.js';
import { checkPackages } from './updates.js';

const platform = process.platform;
const now = '2026-12-15T00:00:00.000Z';
const miseItem = {
  autoUpdate: true,
  manager: 'mise',
  name: 'node',
  options: { minimumReleaseAge: '7d' },
  state: 'present',
  version: '18',
};
function fixture(apt?: ReturnType<typeof scriptedApt>, formulas = builtInFormulas) {
  const paths = makeScratchState(process.getuid?.() ?? 0, platform);
  const open = () => openKeptStore({ now, paths, platform, warn: () => {} });
  let kept = open();
  let log = openLocalLog({ now, paths, platform });
  const mise = scriptedMise(paths.folder);
  const executor = scriptedExecutor(paths.folder, apt?.programs ?? { '/bin/sh': mise.sh });
  const clock = (seconds: number) => () => new Date(Date.parse(now) + seconds * 1000);
  const approve = (
    items: unknown[],
    intervalSeconds = 86400,
    aptElevation = 'sudo',
    aptPeers: unknown[] | undefined = [],
  ) =>
    kept.apply(
      policyId,
      {
        formula: updateFormula.name,
        formulaVersion: updateFormula.version,
        kind: 'record',
        recorded: updatePolicy.parse({
          aptElevation,
          aptPeers,
          intervalSeconds,
          itemFormulaVersion: packageFormula.version,
          items,
        }),
      },
      now,
    );
  const check = (seconds: number) =>
    checkPackages({
      backupDir: () => paths.folder,
      clock: clock(seconds),
      executor,
      formulas,
      kept,
      log,
      stopping: () => false,
    });
  const close = () => {
    log.close();
    kept.close();
  };
  onTestFinished(close);
  return {
    /** Logs a status of the operation on `example` in a run the Hub pushed. */
    append: (payload: Record<string, JsonValue>) =>
      log.append({
        kind: 'operation',
        occurredAt: now,
        payload: { operation: 'packages.item:apt:example', run: newRunIdentity(), ...payload },
      }),
    approve,
    check,
    entries: () => log.readSince(0, 100),
    executor,
    kept: () => kept,
    log: () => log,
    mise,
    restart: () => {
      close();
      kept = open();
      log = openLocalLog({ now, paths, platform });
    },
  };
}

test.each([86400, 3600])(
  'checks once when due at %i seconds across restarts, keeps verified versions, and skips missed intervals',
  async (interval) => {
    const { mise, approve, check, restart, kept, entries } = fixture();
    mise.state.installed.set('node', ['18.1']);
    mise.state.handspike.set('node', '18');
    mise.state.releases = ['18.1', '18.2', '19'];
    await check(interval * 2);
    expect(mise.state.runs).toHaveLength(0);
    approve([miseItem], interval);
    await check(interval - 1);
    expect(mise.state.runs).toHaveLength(0);
    restart();
    expect(appliedPolicy(kept().all())?.items).toEqual([miseItem]);
    await check(interval);
    expect(mise.state.installed.get('node')).toEqual(['18.1', '18.2']);
    expect(
      kept()
        .all()
        .find((row) => row.thing === 'packages.item:mise:node')?.recorded,
    ).toMatchObject({ versions: ['18.1', '18.2'] });
    expect(entries().map((entry) => entry.payload)).toMatchObject([
      { candidate: '18.2', event: 'started', from: ['18.1'] },
      { event: 'completed', to: ['18.1', '18.2'] },
    ]);
    expect(mise.state.runs.some((call) => call.includes('7d'))).toBe(true);
    restart();
    mise.state.runs = [];
    await check(interval * 2 - 1);
    expect(mise.state.runs).toHaveLength(0);
    await check(interval * 5);
    expect(mise.state.runs.filter((call) => call.includes('ls-remote'))).toHaveLength(2);
    expect(entries().at(-1)?.payload).toMatchObject({ candidate: '19', event: 'held' });
    const count = mise.state.runs.length;
    await check(interval * 5 + 1);
    expect(mise.state.runs).toHaveLength(count);
  },
);

const aptItem = {
  autoUpdate: true,
  manager: 'apt',
  name: 'example',
  state: 'present',
  version: '>=18 <19',
};
test('a passwordless check consults the refreshed preferred candidate once, even with a previously current index', async () => {
  const apt = scriptedApt();
  const { approve, check, entries, restart } = fixture(apt);
  apt.install('example', '18.1');
  apt.state.published.set('example', '18.2');
  approve([aptItem], 60, 'user');
  restart();
  await check(60);
  expect(apt.state.packages.get('example')?.version).toBe('18.2');
  expect(apt.changesSince()).toEqual([
    'apt-get update --error-on=any',
    'apt-get install --only-upgrade --no-remove example=18.2',
  ]);
  apt.state.published.set('example', '19');
  await check(120);
  expect(apt.changesSince()).toEqual(['apt-get update --error-on=any']);
  expect(entries().at(-1)?.payload).toMatchObject({
    candidate: '19',
    event: 'held',
    reason: expect.stringContaining('outside'),
  });
  apt.state.published.set('example', '18.3');
  await check(180);
  expect(
    entries()
      .slice(-3)
      .map((x) => x.payload),
  ).toMatchObject([
    { event: 'cleared' },
    { event: 'started' },
    { event: 'completed', to: ['18.3'] },
  ]);
});

test('default elevation, a package hold and a discovered password request survive restarts without password retries', async () => {
  const apt = scriptedApt();
  const { approve, check, entries, restart } = fixture(apt);
  apt.install('example', '18.1');
  apt.state.index.set('example', '18.2');
  approve([aptItem], 60);
  await check(60);
  restart();
  await check(120);
  expect(entries().map((x) => x.payload)).toMatchObject([
    { event: 'held', reason: expect.stringContaining('sudo') },
  ]);
  expect(apt.changesSince()).toEqual([]);
  approve([aptItem], 60, 'user');
  apt.state.packages.get('example')!.want = 'hold';
  await check(180);
  expect(entries().at(-1)?.payload).toMatchObject({
    event: 'hold-changed',
    reason: 'apt-mark hold',
  });
  expect(apt.changesSince()).toEqual([]);
  apt.state.packages.get('example')!.want = 'install';
  apt.install('broken', '1', { status: 'unpacked' });
  await check(240);
  expect(entries().at(-1)?.payload).toMatchObject({
    event: 'hold-changed',
    reason: expect.stringContaining('broken 1 (unpacked)'),
  });
  expect(apt.changesSince()).toEqual([]);
  apt.state.packages.delete('broken');
  apt.state.packages.get('example')!.want = 'install';
  apt.state.password = true;
  await check(300);
  expect(apt.changesSince()).toHaveLength(1);
  expect(entries().at(-1)?.payload).toMatchObject({ reason: expect.stringContaining('sudo') });
  restart();
  apt.state.password = false;
  await check(360);
  expect(apt.changesSince()).toEqual([]);
  expect(apt.state.packages.get('example')?.version).toBe('18.1');
});

test('full passwordless sudo upgrades apt on schedule, and stops as soon as the rules change', async () => {
  const apt = scriptedApt();
  const { approve, check, entries } = fixture(apt);
  apt.install('example', '18.1');
  apt.state.index.set('example', '18.2');
  apt.state.passwordless = true;
  approve([aptItem], 60);
  await check(60);
  expect(apt.state.packages.get('example')?.version).toBe('18.2');
  expect(entries().at(-1)?.payload).toMatchObject({ event: 'completed' });
  apt.changesSince();
  apt.state.index.set('example', '18.3');
  apt.state.passwordless = false;
  await check(120);
  expect(apt.changesSince()).toEqual([]);
  expect(entries().at(-1)?.payload).toMatchObject({ reason: expect.stringContaining('sudo') });
  apt.state.passwordless = true;
  await check(180);
  expect(apt.state.packages.get('example')?.version).toBe('18.3');
});

test('a scheduled upgrade that may still run is recorded as interrupted, and no other starts beside it', async () => {
  const apt = scriptedApt();
  const { approve, check, entries } = fixture(apt);
  for (const name of ['example', 'other']) {
    apt.install(name, '18.1');
    apt.state.index.set(name, '18.2');
  }
  apt.state.passwordless = true;
  const sudo = apt.programs['/usr/bin/sudo']!;
  apt.programs['/usr/bin/sudo'] = (args, options) => {
    if (args.includes('--only-upgrade')) {
      throw new OutcomeUnknownError();
    }
    return sudo(args, options);
  };
  approve([aptItem, { ...aptItem, name: 'other' }], 60);
  await check(60);
  expect(entries().map(({ payload }) => payload)).toMatchObject([
    { event: 'started' },
    { event: 'interrupted', reason: expect.stringContaining('may still run') },
  ]);
});

const example = 'packages.item:apt:example';

/** Two packages with an upgrade ready, and an entry for the first that leaves its outcome unknown. */
function unsettled() {
  const apt = scriptedApt();
  const f = fixture(apt);
  for (const name of ['example', 'other']) {
    apt.install(name, '18.1');
    apt.state.index.set(name, '18.2');
  }
  apt.state.passwordless = true;
  f.approve([aptItem, { ...aptItem, name: 'other' }], 60);
  return {
    ...f,
    apt,
    ofExample: () =>
      f
        .entries()
        .map(({ payload }) => payload as Record<string, unknown>)
        .filter(({ operation, subject }) => (subject ?? operation) === example),
    version: (name: string) => apt.state.packages.get(name)?.version,
  };
}

test('an upgrade whose outcome is unknown is held across intervals and restarts, and others go on', async () => {
  const { check, log, ofExample, restart, version } = unsettled();
  // The Agent stopped during the upgrade.
  agentActivity(log()).begin(example, { reason: 'scheduled package upgrade' }, now);
  restart();
  settleRunsAtStart(log(), now);
  await check(60);
  restart();
  await check(120);
  expect(version('example')).toBe('18.1');
  expect(version('other')).toBe('18.2');
  expect(ofExample()).toMatchObject([
    { event: 'started' },
    { event: 'interrupted' },
    { candidate: '18.2', event: 'held', reason: expect.stringMatching(/unknown.*Check.*apply/u) },
  ]);
});

test('a pushed change of unknown outcome holds the upgrade of its package, until one with a known outcome', async () => {
  const { append, check, ofExample, version } = unsettled();
  append({ detail: 'It may still run.', interrupted: true, status: 'failed' });
  append({ detail: 'The run stopped.', status: 'skipped' });
  await check(60);
  expect(version('example')).toBe('18.1');
  expect(ofExample().at(-1)).toMatchObject({ event: 'held' });
  // The operator applied again, and that change did not take.
  append({ detail: 'It failed.', status: 'failed' });
  await check(120);
  expect(version('example')).toBe('18.2');
  expect(ofExample().slice(-3)).toMatchObject([
    { event: 'cleared' },
    { event: 'started' },
    { event: 'completed' },
  ]);
});

test('an upgrade that landed after its outcome was unknown is no longer held', async () => {
  const { append, apt, check, ofExample } = unsettled();
  append({ detail: 'It may still run.', interrupted: true, status: 'failed' });
  await check(60);
  apt.install('example', '18.2');
  await check(120);
  expect(ofExample().slice(-2)).toMatchObject([{ event: 'held' }, { event: 'cleared' }]);
});

test('an unavailable candidate, failed refresh or missing item grants nothing, and a failed write keeps the old check', async () => {
  const apt = scriptedApt();
  const { approve, check, entries, kept } = fixture(apt);
  approve([aptItem], 60, 'user');
  apt.state.index.set('example', '18.2');
  await check(60);
  apt.install('example', '18.1');
  apt.state.fail.set('apt-cache policy example', undefined);
  await check(120);
  expect(apt.changesSince()).toEqual([]);
  apt.state.fail.clear();
  apt.state.unreachable = true;
  await check(180);
  expect(apt.changesSince()).toEqual(['apt-get update --error-on=any']);
  apt.state.unreachable = false;
  apt.state.conflicts.add('example');
  await check(240);
  expect(entries().map((x) => x.payload)).toMatchObject([
    { event: 'started' },
    { event: 'failed' },
  ]);
  expect(
    kept()
      .all()
      .map((row) => row.thing),
  ).toEqual([policyId]);
  expect(apt.state.packages.get('example')?.version).toBe('18.1');
});

test('a project-only installation stays untouched, and a discovered need holds an eligible global tool', async () => {
  const { mise, approve, check, kept, entries } = fixture();
  mise.state.installed.set('node', ['18.1']);
  mise.state.releases = ['18.1', '18.2'];
  approve([miseItem], 60);
  await check(60);
  expect(mise.writesSince()).toEqual([]);
  expect(entries()).toHaveLength(0);
  mise.state.handspike.set('node', '18');
  kept().packageSudo('packages.item:mise:node', true);
  await check(120);
  expect(mise.writesSince()).toEqual([]);
  expect(entries().map((entry) => entry.payload)).toMatchObject([
    { event: 'held', reason: expect.stringContaining('sudo') },
  ]);
});

test('a policy approved under another package formula grants nothing after restart', async () => {
  const { kept, restart, check, mise } = fixture();
  mise.state.handspike.set('node', '18');
  mise.state.installed.set('node', ['18.1']);
  mise.state.releases = ['18.2'];
  kept().apply(
    policyId,
    {
      formula: updateFormula.name,
      formulaVersion: updateFormula.version,
      kind: 'record',
      recorded: {
        aptElevation: 'sudo',
        intervalSeconds: 60,
        itemFormulaVersion: 1,
        items: [miseItem],
      },
    },
    now,
  );
  restart();
  await check(60);
  expect(mise.state.runs).toHaveLength(0);
});

test('a scheduled apt dependency conflict is held, not attempted, and survives restart', async () => {
  const apt = scriptedApt();
  const { approve, check, restart, entries } = fixture(apt);
  apt.install('example', '18.1');
  apt.install('libexample', '18.1');
  apt.state.published.set('example', '18.2').set('libexample', '19');
  apt.state.fail.set('apt-get -s install --only-upgrade --no-remove example=18.2 libexample=18.1', {
    code: 100,
    stderr: 'unmet dependencies',
    stdout: '',
  });
  approve([{ ...aptItem, aptPins: ['libexample'] }], 60, 'user');
  restart();
  await check(60);
  expect(entries().map((e) => e.payload)).toMatchObject([
    { candidate: '18.2', event: 'held', reason: expect.stringContaining('libexample') },
  ]);
  expect(apt.changesSince()).toEqual(['apt-get update --error-on=any']);
  expect(apt.state.packages.get('libexample')?.version).toBe('18.1');
});

test('an adapter reporting a known network effect prevents an unattended upgrade under an old policy', async () => {
  const apt = scriptedApt();
  const formulas = new Map(builtInFormulas);
  formulas.set(packageFormula.name, { ...packageFormula, changesNetwork: () => true });
  const { approve, check, entries } = fixture(apt, formulas);
  apt.install('example', '18.1');
  apt.state.published.set('example', '18.2');
  approve([aptItem], 60, 'user');
  await check(60);
  expect(apt.changesSince()).toEqual([]);
  expect(entries().at(-1)?.payload).toMatchObject({
    event: 'held',
    reason: expect.stringContaining('network'),
  });
});

test('a previously delegated VPN upgrade stays held on restart while unrelated upgrades run', async () => {
  const apt = scriptedApt();
  const { approve, check, entries, restart } = fixture(apt);
  apt.install('tailscale', '18.1');
  apt.install('example', '18.1');
  apt.state.published.set('tailscale', '18.2').set('example', '18.2');
  approve([{ ...aptItem, name: 'tailscale' }, aptItem], 60, 'user');
  restart();
  await check(60);
  expect(apt.state.packages.get('tailscale')?.version).toBe('18.1');
  expect(apt.state.packages.get('example')?.version).toBe('18.2');
  expect(entries().map((entry) => entry.payload)).toContainEqual(
    expect.objectContaining({
      event: 'held',
      reason: expect.stringContaining('network'),
      subject: 'packages.item:apt:tailscale',
    }),
  );
});

/** An `example` whose 18.2 makes apt move a declared library from 18.1 to `to`. */
function withLibrary(to: string) {
  const apt = scriptedApt();
  apt.install('example', '18.1');
  apt.install('libexample', '18.1', { mark: 'auto' });
  apt.state.published.set('example', '18.2').set('libexample', to);
  apt.state.moves.set('example=18.2', new Map([['libexample', to]]));
  return apt;
}
const versions = (apt: ReturnType<typeof scriptedApt>) =>
  ['example', 'libexample'].map((name) => apt.state.packages.get(name)?.version);

test.each([
  ['19', { within: '>=18 <19' }, 'outside >=18 <19'],
  ['18.2', {}, 'no permission to change automatically'],
])(
  'a scheduled upgrade that moves a declared library to %s against %o is held across restarts',
  async (to, permission, reason) => {
    const apt = withLibrary(to);
    const { approve, check, restart, entries } = fixture(apt);
    approve([aptItem], 60, 'user', [
      { name: 'example', within: '>=18 <19' },
      { name: 'libexample', ...permission },
    ]);
    restart();
    await check(60);
    expect(entries().map((e) => e.payload)).toMatchObject([
      { candidate: '18.2', event: 'held', reason: expect.stringContaining(reason) },
    ]);
    expect(apt.changesSince()).toEqual(['apt-get update --error-on=any']);
    expect(versions(apt)).toEqual(['18.1', '18.1']);
  },
);

test('a scheduled upgrade goes ahead when the declared library it moves stays within its permission', async () => {
  const apt = withLibrary('18.2');
  const { approve, check, entries } = fixture(apt);
  approve([aptItem], 60, 'user', [{ name: 'libexample', within: '>=18 <19' }]);
  await check(60);
  expect(entries().map((e) => e.payload)).toMatchObject([
    { event: 'started' },
    { event: 'completed', to: ['18.2'] },
  ]);
  expect(versions(apt)).toEqual(['18.2', '18.2']);
});

test('a policy kept from before it listed the other apt packages holds apt upgrades until the next apply', async () => {
  const apt = withLibrary('18.2');
  const { approve, check, entries, kept, restart } = fixture(apt);
  approve([aptItem], 60, 'user');
  const row = kept()
    .all()
    .find(({ thing }) => thing === policyId)!;
  const { aptPeers: _peers, ...recorded } = appliedPolicy([row])!;
  kept().apply(
    policyId,
    { formula: row.formula, formulaVersion: row.formulaVersion, kind: 'record', recorded },
    now,
  );
  restart();
  await check(60);
  expect(entries().map((e) => e.payload)).toMatchObject([
    { event: 'held', reason: expect.stringContaining('apply') },
  ]);
  expect(versions(apt)).toEqual(['18.1', '18.1']);
});
