import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';
import { z } from 'zod';

import { scriptedExecutor } from '../../executor/scripted.js';
import type { Host } from '../../fleet/schema.js';
import type { KeptThing } from '../../formula/drift.js';
import { scriptedApt } from '../../packages/apt-fixture.js';
import { inspectScript } from '../../packages/apt.js';
import { scriptedMise } from '../../packages/mise-fixture.js';
import {
  aptItem,
  brewItem,
  miseItem,
  packageObservation,
  packageScope,
  packageSelection,
} from '../../packages/schema.js';
import type { PackageScope } from '../../packages/schema.js';
import { selectionDigest } from '../../packages/selection.js';
import { stableJson } from '../../settings/values.js';
import { sha256 } from '../files.js';
import type { CaptureContext } from '../types.js';
import { packages } from './packages.js';

const host = (os: Host['os']): Host => ({
  access: 'admin',
  grants: [],
  lifecycle: 'long-lived',
  name: 'node-a',
  os,
  tags: [],
});

const node = miseItem.parse({ manager: 'mise', name: 'node', state: 'present', version: '22' });
const hello = brewItem.parse({
  manager: 'brew',
  kind: 'formula',
  name: 'hello',
  state: 'present',
  greedy: false,
});

/**
 * A capture context over a scripted mise and a scripted apt, which is not present until a test
 * says so; any brew program run fails the test.
 */
function context(os: Host['os'], scope: PackageScope, kept: KeptThing[] = []) {
  const home = makeScratchDirectory('packages-capture');
  const mise = scriptedMise(home);
  const apt = scriptedApt();
  apt.state.present = false;
  const executor = scriptedExecutor(home, {
    ...apt.programs,
    '/bin/sh': (args, options) =>
      args[1] === inspectScript ? apt.programs['/bin/sh']!(args, options) : mise.sh(args, options),
    '/opt/homebrew/bin/brew': () => {
      throw new Error('brew must not run');
    },
  });
  const ctx: CaptureContext = {
    host: host(os),
    home,
    env: {},
    packages: scope,
    kept,
    files: [],
    signal: new AbortController().signal,
    executor,
    run: executor.run,
    memo: (_key, read) => read(),
  };
  return { ctx, mise, apt };
}

test('packages apply to every Node: Homebrew on macOS, and mise anywhere', () => {
  expect(packages.appliesTo(host('debian'))).toBe(true);
  expect(packages.appliesTo(host('darwin'))).toBe(true);
});

test('off macOS the source reads mise alone, and reports Homebrew as absent', async () => {
  const { ctx, mise } = context('debian', { inventory: true, items: [], mise: [node] });
  mise.state.installed.set('node', ['20.1.0', '22.4.1']);
  mise.state.handspike.set('node', '22');
  const outcome = await packages.capture(ctx);
  expect(outcome.status).toBe('captured');
  const data = packageObservation.parse(outcome.status === 'captured' ? outcome.data : undefined);
  expect(data).toMatchObject({ installed: false, writable: false, otherOwner: false, rows: [] });
  expect(data.selection).toBe(selectionDigest(ctx.packages, 'brew'));
  expect(data.mise).toMatchObject({
    selection: selectionDigest(ctx.packages, 'mise'),
    installed: true,
    writable: true,
    rows: [
      {
        manager: 'mise',
        name: 'node',
        versions: ['20.1.0', '22.4.1'],
        reason: 'direct',
        outdated: false,
        declared: true,
        installedByHandspike: false,
      },
    ],
    tools: [{ name: 'node', source: '~/.config/mise/conf.d/handspike.toml', met: true }],
  });
});

test('an absent mise is not a failure', async () => {
  const { ctx, mise } = context('debian', { inventory: true, items: [], mise: [node] });
  mise.state.located = 'none';
  const outcome = await packages.capture(ctx);
  expect(outcome).toMatchObject({ status: 'captured', summary: 'mise absent' });
});

test('a failed read of mise fails the capture, so it never reads as nothing installed', async () => {
  const { ctx, mise } = context('debian', { inventory: true, items: [] });
  mise.state.fail.set('ls --installed --json', { code: 1, stdout: '', stderr: '' });
  await expect(packages.capture(ctx)).rejects.toThrow('mise');
});

test('with reporting off, undeclared mise tools are left out, and declared ones kept', async () => {
  const { ctx, mise } = context('debian', { inventory: false, items: [], mise: [node] });
  mise.state.installed.set('node', ['22.4.1']);
  mise.state.installed.set('jq', ['1.7.1']);
  const outcome = await packages.capture(ctx);
  const data = packageObservation.parse(outcome.status === 'captured' ? outcome.data : undefined);
  expect(data.mise?.rows.map((row) => row.name)).toEqual(['node']);
});

test('the mise checks and markers the Agent keeps are reported under mise, apart from Homebrew', async () => {
  const kept: KeptThing[] = [
    {
      thing: 'packages.item:mise:node',
      formula: 'packages.item',
      formulaVersion: 2,
      recorded: { item: node, versions: ['22.4.1'], installedByHandspike: true },
    },
    {
      thing: 'packages.item:mise:npm:prettier',
      formula: 'packages.item',
      formulaVersion: 2,
      recorded: null,
      unchecked: 'lost',
    },
    {
      thing: 'packages.item:brew:formula:hello',
      formula: 'packages.item',
      formulaVersion: 2,
      recorded: { item: hello, versions: ['1.0'], installedByHandspike: false },
    },
  ];
  const { ctx, mise } = context('debian', { inventory: true, items: [] }, kept);
  mise.state.installed.set('node', ['22.4.1']);
  const outcome = await packages.capture(ctx);
  const data = packageObservation.parse(outcome.status === 'captured' ? outcome.data : undefined);
  expect(data.checks.map((check) => check.item.name)).toEqual(['hello']);
  expect(data.markers).toEqual([]);
  expect(data.mise?.checks.map((check) => check.item.name)).toEqual(['node']);
  expect(data.mise?.markers).toEqual(['packages.item:mise:npm:prettier']);
  expect(data.mise?.rows[0]).toMatchObject({ name: 'node', installedByHandspike: true });
  // A withdrawn tool the Agent still checks is read, so its check can retire.
  expect(data.mise?.tools.map((tool) => tool.name)).toEqual(['node']);
});

// ADR-0040: an Agent from the release before mise parses the Hub's answer with a scope whose items
// are Homebrew items only, and digests the selection it parsed.
const olderScope = z.object({ inventory: z.boolean(), items: z.array(brewItem) });
const olderDigest = (scope: unknown) => sha256(stableJson(olderScope.parse(scope)));

test('an older Agent parses a scope that names mise tools, and its Homebrew capture stays current', () => {
  const scope = packageScope.parse({ inventory: true, items: [hello], mise: [node] });
  expect(olderScope.safeParse(scope).success).toBe(true);
  expect(olderScope.parse(scope)).toEqual({ inventory: true, items: [hello] });
  expect(olderDigest(scope)).toBe(selectionDigest(scope, 'brew'));
  // Adding or removing a mise tool leaves Homebrew's selection as it was.
  expect(selectionDigest({ inventory: true, items: [hello] }, 'brew')).toBe(
    selectionDigest(scope, 'brew'),
  );
  expect(selectionDigest({ inventory: true, items: [hello] }, 'mise')).not.toBe(
    selectionDigest(scope, 'mise'),
  );
});

test('a Hub parses an older Agent’s Homebrew-only observation, and finds no mise in it', () => {
  const older = {
    installed: true,
    writable: true,
    otherOwner: false,
    rows: [],
    selection: olderDigest({ inventory: true, items: [hello] }),
    checks: [],
    markers: [],
  };
  const data = packageObservation.parse(older);
  expect(data.mise).toBeUndefined();
  expect(data.selection).toBe(selectionDigest({ inventory: true, items: [hello], mise: [node] }));
});

const curl = aptItem.parse({ manager: 'apt', name: 'curl', state: 'present', version: 'latest' });
const iperf3 = aptItem.parse({ manager: 'apt', name: 'iperf3', state: 'absent' });

test('on Linux the source reports apt: installed packages, reasons, holds, updates and the index', async () => {
  const kept: KeptThing[] = [
    {
      thing: 'packages.item:apt:curl',
      formula: 'packages.item',
      formulaVersion: 2,
      recorded: { item: curl, versions: ['8.14.1-2'], installedByHandspike: true },
    },
    {
      thing: 'packages.item:apt:jq',
      formula: 'packages.item',
      formulaVersion: 2,
      recorded: null,
      unchecked: 'lost',
    },
  ];
  const { ctx, apt } = context('debian', { inventory: true, items: [], apt: [curl] }, kept);
  apt.state.present = true;
  apt.install('curl', '8.14.1-2');
  apt.install('libcurl4t64', '8.14.1-2', { mark: 'auto' });
  apt.install('openssl', '3.5.7-1~deb13u3', { want: 'hold' });
  apt.install('sl', '5.02-1+b1', { status: 'config-files', want: 'hold' });
  apt.state.index.set('curl', '8.14.1-3');
  const outcome = await packages.capture(ctx);
  expect(outcome).toMatchObject({ status: 'captured', summary: '0 mise tools, 4 apt packages' });
  const data = packageObservation.parse(outcome.status === 'captured' ? outcome.data : undefined);
  expect(data.apt).toMatchObject({
    selection: selectionDigest(ctx.packages, 'apt'),
    installed: true,
    refreshedAt: '2026-12-15T23:48:40.000Z',
    interrupted: false,
    removals: [],
    checks: [{ item: curl, versions: ['8.14.1-2'], installedByHandspike: true }],
    markers: ['packages.item:apt:jq'],
    // A hold on a package that is not installed is reported too: it stops apt installing it.
    held: [
      { name: 'openssl', architecture: 'arm64' },
      { name: 'sl', architecture: 'arm64' },
    ],
  });
  expect(
    data.apt?.rows.map((row) => [
      row.name,
      row.reason,
      row.outdated,
      row.held,
      row.declared,
      row.installedByHandspike,
    ]),
  ).toEqual([
    ['dpkg', 'direct', false, false, false, false],
    ['curl', 'direct', true, false, true, true],
    ['libcurl4t64', 'dependency', false, false, false, false],
    ['openssl', 'direct', false, true, false, false],
  ]);
  // Nothing apt reads asks for sudo.
  expect(apt.state.runs.some((run) => run.startsWith('sudo'))).toBe(false);
});

test('with reporting off, undeclared apt packages are left out and never asked about updates', async () => {
  const { ctx, apt } = context('debian', { inventory: false, items: [], apt: [curl] });
  apt.state.present = true;
  apt.install('curl', '8.14.1-2');
  apt.install('jq', '1.7.1-6', { want: 'hold' });
  const outcome = await packages.capture(ctx);
  const data = packageObservation.parse(outcome.status === 'captured' ? outcome.data : undefined);
  expect(data.apt?.rows.map((row) => row.name)).toEqual(['curl']);
  expect(data.apt?.held).toEqual([]);
  expect(apt.state.runs).toContain('apt-cache policy curl');
});

test('each absence whose package is installed reports what else apt would remove, or that apt refuses', async () => {
  const libcurl = aptItem.parse({ manager: 'apt', name: 'libcurl4t64', state: 'absent' });
  const base = aptItem.parse({ manager: 'apt', name: 'base-files', state: 'absent' });
  const { ctx, apt } = context('debian', {
    inventory: true,
    items: [],
    apt: [iperf3, libcurl, base, aptItem.parse({ manager: 'apt', name: 'jq', state: 'absent' })],
  });
  apt.state.present = true;
  apt.install('iperf3', '3.18-2');
  apt.install('libcurl4t64', '8.14.1-2', { mark: 'auto' });
  apt.install('curl', '8.14.1-2');
  apt.install('base-files', '13.8');
  apt.state.dependents.set('libcurl4t64', ['curl']);
  apt.state.protectedPackages.add('base-files');
  const outcome = await packages.capture(ctx);
  const data = packageObservation.parse(outcome.status === 'captured' ? outcome.data : undefined);
  expect(data.apt?.removals).toEqual([
    { name: 'iperf3', others: [] },
    { name: 'libcurl4t64', others: ['curl'] },
    { name: 'base-files', others: null },
  ]);
  // jq is not installed, so nothing simulates its removal.
  expect(apt.state.runs).not.toContain('apt-get -s remove jq');
});

test('on a Mac apt reads as not installed, running nothing but the check for its tools', async () => {
  const { ctx, apt } = context('darwin', { inventory: false, items: [], apt: [curl] });
  const outcome = await packages.capture(ctx);
  const data = packageObservation.parse(outcome.status === 'captured' ? outcome.data : undefined);
  expect(data.apt).toMatchObject({ installed: false, rows: [], removals: [] });
  expect(apt.state.runs).toEqual(['inspect']);
});

test('a failed read of apt fails the capture, so it never reads as nothing installed', async () => {
  const { ctx, apt } = context('debian', { inventory: true, items: [] });
  apt.state.present = true;
  apt.state.fail.set('apt-mark showmanual', { code: 100, stdout: '', stderr: '' });
  await expect(packages.capture(ctx)).rejects.toThrow('apt-mark showmanual');
});

test('an Agent from before apt drops the apt items of a scope, and its other selections stay current', () => {
  const scope = packageScope.parse({ inventory: true, items: [hello], mise: [node], apt: [curl] });
  const beforeApt = z.object({
    inventory: z.boolean(),
    items: z.array(brewItem),
    mise: z.array(miseItem).optional(),
  });
  expect(beforeApt.parse(scope)).toEqual({ inventory: true, items: [hello], mise: [node] });
  expect(olderDigest(scope)).toBe(selectionDigest(scope, 'brew'));
  expect(selectionDigest({ inventory: true, items: [hello], mise: [node] }, 'mise')).toBe(
    selectionDigest(scope, 'mise'),
  );
  expect(selectionDigest({ inventory: true, items: [] }, 'apt')).not.toBe(
    selectionDigest(scope, 'apt'),
  );
});

test('a Hub parses an observation from an Agent before apt, and finds no apt in it', () => {
  const beforeApt = {
    installed: false,
    writable: false,
    otherOwner: false,
    rows: [],
    selection: olderDigest({ inventory: true, items: [] }),
    checks: [],
    markers: [],
    mise: {
      installed: false,
      writable: false,
      rows: [],
      selection: selectionDigest({ inventory: true }, 'mise'),
      tools: [],
      checks: [],
      markers: [],
    },
  };
  expect(packageObservation.parse(beforeApt).apt).toBeUndefined();
});

test('strict older Agents skip new rules, so their captures cannot settle the new selections', async () => {
  const range = aptItem.parse({ ...curl, version: '>=18 <19' });
  const scoped = { ...node, options: { minimumReleaseAge: '7d' } };
  const current = packageSelection({ items: [hello, range, scoped] });
  const legacy = z
    .object({
      inventory: z.boolean(),
      items: z.array(brewItem),
      mise: z
        .array(
          z.strictObject({
            manager: z.literal('mise'),
            name: z.string(),
            state: z.enum(['present', 'absent']),
            version: z.string().optional(),
          }),
        )
        .optional(),
      apt: z
        .array(
          z.strictObject({
            manager: z.literal('apt'),
            name: z.string(),
            state: z.enum(['present', 'absent']),
            version: z.literal('latest').optional(),
          }),
        )
        .optional(),
    })
    .parse(current);
  expect(selectionDigest(legacy, 'brew')).toBe(selectionDigest(current, 'brew'));
  for (const manager of ['apt', 'mise'] as const) {
    expect(selectionDigest(legacy, manager)).not.toBe(selectionDigest(current, manager));
  }
  const { ctx, apt } = context('debian', packageScope.parse(current));
  apt.state.present = true;
  apt.install('curl', '18.1');
  apt.state.index.set('curl', '19');
  const outcome = await packages.capture(ctx);
  const data = packageObservation.parse(outcome.status === 'captured' ? outcome.data : undefined);
  expect(data.apt?.rows.find((row) => row.name === 'curl')).toMatchObject({
    declared: true,
    outdated: true,
    candidate: '19',
    update: { status: 'held', reason: expect.stringContaining('outside >=18 <19') },
  });
});

test('a declared short selector distinguishes an eligible patch from a newer major, and keeps installed versions when discovery fails', async () => {
  const { ctx, mise } = context('debian', { inventory: true, items: [], mise: [node] });
  mise.state.installed.set('node', ['22.4.1']);
  mise.state.handspike.set('node', '22');
  mise.state.releases = ['22.4.1', '22.4.2', '23.0.0'];
  const read = async () => {
    const outcome = await packages.capture(ctx);
    return packageObservation.parse(outcome.status === 'captured' ? outcome.data : undefined).mise
      ?.rows[0];
  };
  expect(await read()).toMatchObject({
    outdated: true,
    candidate: '23.0.0',
    update: { status: 'eligible', target: '22.4.2' },
  });
  mise.state.fail.set('ls-remote --json node', { code: 1, stdout: '', stderr: 'secret' });
  expect(await read()).toMatchObject({ versions: ['22.4.1'], update: { status: 'unknown' } });
});

test('a missing or failed policy lookup gives no evidence that even an exact Debian pin is current', async () => {
  const pin = aptItem.parse({ ...curl, version: '18.1' });
  const { ctx, apt } = context('debian', packageSelection({ inventory: false, items: [pin] }));
  apt.state.present = true;
  apt.install('curl', '18.1');
  apt.state.fail.set('apt-cache policy curl', { code: 1, stdout: '', stderr: 'secret' });
  const outcome = await packages.capture(ctx);
  const row = packageObservation.parse(outcome.status === 'captured' ? outcome.data : undefined).apt
    ?.rows[0];
  expect(row?.outdated).toBeUndefined();
  expect(row?.update?.status).toBe('unknown');
});

test('a moved numeric mise pin identifies the requested target and refuses to downgrade an active release', async () => {
  const pin = miseItem.parse({ ...node, version: '22.4.1' });
  const { ctx, mise } = context('debian', packageSelection({ items: [pin] }));
  mise.state.releases = ['22.4.0', '22.4.1', '22.5.0'];
  const read = async (current: string) => {
    mise.state.installed.set('node', [current]);
    mise.state.handspike.set('node', current);
    const outcome = await packages.capture(ctx);
    return packageObservation.parse(outcome.status === 'captured' ? outcome.data : undefined).mise
      ?.rows[0]?.update;
  };
  expect(await read('22.4.0')).toEqual({ status: 'eligible', target: '22.4.1' });
  expect(await read('22.5.0')).toMatchObject({
    status: 'held',
    reason: expect.stringContaining('downgrade'),
  });
});

test('a release installed by a project is not the global baseline for a mise range', async () => {
  const { ctx, mise } = context('debian', { inventory: true, items: [], mise: [node] });
  mise.state.installed.set('node', ['23.0.0']);
  mise.state.releases = ['22.4.2', '23.0.0'];
  const outcome = await packages.capture(ctx);
  expect(
    packageObservation.parse(outcome.status === 'captured' ? outcome.data : undefined).mise
      ?.rows[0],
  ).toMatchObject({ versions: ['23.0.0'], update: { status: 'eligible', target: '22.4.2' } });
});

test('between checks an undeclared global tool uses its last availability, and a changed selection cannot reuse it', async () => {
  const { ctx, mise } = context('debian', { inventory: true, items: [] });
  mise.state.installed.set('node', ['18.1']);
  mise.state.handspike.set('node', '18');
  mise.state.outdated.add('node');
  const first = await packages.capture(ctx);
  const prior = packageObservation.parse(first.status === 'captured' ? first.data : undefined);
  expect(prior.mise?.rows[0]?.outdated).toBe(true);
  mise.state.runs = [];
  const again = await packages.capture({ ...ctx, packageCache: prior });
  expect(again).toEqual(first);
  expect(mise.state.runs.filter((run) => run.startsWith('check '))).toEqual([]);
  mise.state.releases = ['18.1', '19'];
  const changed = await packages.capture({
    ...ctx,
    packageCache: prior,
    packages: { inventory: true, items: [], mise: [{ ...node, version: '18' }] },
  });
  expect(changed).toMatchObject({
    data: { mise: { rows: [{ candidate: '19', update: { status: 'held' } }] } },
  });
});

test('the next capture retries failed apt and mise lookups without waiting for the daily check', async () => {
  const { ctx, apt, mise } = context(
    'debian',
    packageSelection({ inventory: false, items: [node, curl] }),
  );
  apt.state.present = true;
  apt.install('curl', '18.1');
  apt.state.index.set('curl', '18.2');
  mise.state.handspike.set('node', '22');
  mise.state.installed.set('node', ['22.4.1']);
  mise.state.releases = ['22.4.1', '22.5.0'];
  const failure = { code: 1, stdout: '', stderr: 'unavailable' };
  apt.state.fail.set('apt-cache policy curl', failure);
  mise.state.fail.set('ls-remote --json node', failure);
  const first = await packages.capture(ctx);
  const prior = packageObservation.parse(first.status === 'captured' ? first.data : undefined);
  expect(prior.apt?.rows[0]?.update?.status).toBe('unknown');
  expect(prior.mise?.rows[0]?.update?.status).toBe('unknown');
  apt.state.fail.clear();
  mise.state.fail.clear();
  expect(await packages.capture({ ...ctx, packageCache: prior })).toMatchObject({
    data: {
      apt: { rows: [{ candidate: '18.2', update: { status: 'eligible' } }] },
      mise: { rows: [{ candidate: '22.5.0', update: { status: 'eligible' } }] },
    },
  });
});
