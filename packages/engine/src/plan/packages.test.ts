import { expect, test } from 'vite-plus/test';

import type { CaptureOutcome } from '../capture/types.js';
import type { Host } from '../fleet/schema.js';
import type { Composed } from '../layers/compose.js';
import { handspikeMiseFile } from '../packages/mise.js';
import { aptItem, brewItem, miseItem, packageObservation } from '../packages/schema.js';
import type { AptItem, MiseItem, PackageItem, PackageObservation } from '../packages/schema.js';
import { selectionDigest } from '../packages/selection.js';
import {
  aptHolds,
  aptReportHold,
  miseOverrideHold,
  miseReportHold,
  packagesPlanner,
} from './packages.js';

const host = (os: Host['os']): Host => ({
  access: 'admin',
  grants: [],
  lifecycle: 'long-lived',
  name: 'node-a',
  os,
  tags: [],
});

const tool = (fields: Partial<MiseItem> & { name: string }): MiseItem =>
  miseItem.parse({ manager: 'mise', state: 'present', ...fields });
const hello = brewItem.parse({
  manager: 'brew',
  kind: 'formula',
  name: 'hello',
  state: 'present',
  greedy: false,
});
const node = tool({ name: 'node', version: '22' });

const composed = (os: Host['os'], items: PackageItem[], inventory = true) =>
  ({
    host: host(os),
    origins: [],
    packages: { setup: {}, inventory, items, sources: new Map() },
  }) as unknown as Composed;

type MiseData = NonNullable<PackageObservation['mise']>;

/** A Node's package observation, current for `items`, with mise settled for `node`. */
function observation(items: PackageItem[], mise: Partial<MiseData> | null = {}) {
  const selection = { inventory: true, items };
  const data: PackageObservation = {
    installed: false,
    writable: false,
    otherOwner: false,
    rows: [],
    selection: selectionDigest(selection, 'brew'),
    checks: [],
    markers: [],
    ...(mise === null
      ? {}
      : {
          mise: {
            installed: true,
            writable: true,
            rows: [
              {
                manager: 'mise',
                name: 'node',
                versions: ['22.4.1'],
                reason: 'direct',
                outdated: false,
                declared: true,
                installedByHandspike: true,
              },
            ],
            selection: selectionDigest(selection, 'mise'),
            tools: [
              {
                name: 'node',
                files: [handspikeMiseFile],
                source: handspikeMiseFile,
                requested: '22',
                met: true,
                prunable: [],
              },
            ],
            checks: [{ item: node, versions: ['22.4.1'], installedByHandspike: true }],
            markers: [],
            ...mise,
          },
        }),
  };
  return new Map<string, CaptureOutcome>([
    ['packages', { provider: 'packages', status: 'captured', summary: '', data }],
  ]);
}

const plan = (os: Host['os'], items: PackageItem[], observed: Map<string, CaptureOutcome>) =>
  packagesPlanner.plan(composed(os, items), observed, '/home/user');

test('a refused Homebrew item names each place that declares it and the package', async () => {
  const placement = { at: 'recipes.tool.packages.hello', requires: [], uses: [] };
  const declared = {
    ...composed('debian', [hello]),
    origins: [{ path: ['packages', 'brew:formula:hello'], scopes: ['base'] }],
  } as Composed;
  await expect(packagesPlanner.plan(declared, new Map(), undefined)).rejects.toThrow(
    'layers/base/packages.yaml is invalid: Homebrew packages require a macOS Node, not debian: brew:formula:hello. Declare it where only Macs get it, such as in layers/os-darwin.',
  );
  const placed = {
    ...composed('debian', [hello]),
    packages: {
      ...composed('debian', [hello]).packages,
      sources: new Map([['brew:formula:hello', { declaredIn: [], placements: [placement] }]]),
    },
  } as unknown as Composed;
  await expect(packagesPlanner.plan(placed, new Map(), undefined)).rejects.toThrow(
    /^recipes\.yaml: recipes\.tool\.packages\.hello is invalid: Homebrew/u,
  );
});

test('a second plan with the same declarations and settled observations needs no operation', async () => {
  expect(await plan('debian', [node], observation([node]))).toEqual([]);
  expect(await plan('darwin', [node], observation([node]))).toEqual([]);
});

test('a Homebrew item on a Node that is not a Mac fails its plan, and mise items plan there', async () => {
  await expect(plan('debian', [hello, node], observation([hello, node]))).rejects.toThrow(
    'Homebrew packages require a macOS Node',
  );
  const changes = await plan('debian', [tool({ name: 'jq' })], observation([tool({ name: 'jq' })]));
  expect(changes.map((change) => [change.op?.id, change.action, change.hold])).toEqual([
    ['packages.item:mise:jq', 'install', undefined],
    ['packages.item:mise:node', 'remove', undefined],
  ]);
  expect(changes[1]?.detail).toBe('retire the check of mise node');
});

test('mise work waits for an Agent that reports mise, as one from before mise does not', async () => {
  const older = observation([hello, node], null);
  const changes = await plan('darwin', [hello, node], older);
  expect(changes.map((change) => [change.op?.id, change.hold])).toEqual([
    ['packages.item:brew:formula:hello', undefined],
    ['packages.item:mise:node', miseReportHold],
  ]);
  expect(changes[1]?.detail).toBe('waiting for an Agent that reports mise');
  // An older Agent off macOS skips the package source altogether.
  const skipped = new Map<string, CaptureOutcome>([
    ['packages', { provider: 'packages', status: 'skipped', summary: 'does not apply to debian' }],
  ]);
  expect((await plan('debian', [node], skipped)).map((change) => change.hold)).toEqual([
    miseReportHold,
  ]);
});

test('without a current capture of the selection mise work holds for one', async () => {
  const jq = tool({ name: 'jq' });
  expect((await plan('debian', [node], new Map())).map((change) => change.hold)).toEqual([
    'a current package capture',
  ]);
  expect(
    (await plan('debian', [node, jq], observation([node]))).map((change) => change.hold),
  ).toEqual(['a current package capture', 'a current package capture']);
});

test('an outranking global file holds the item and names the file', async () => {
  const changes = await plan(
    'debian',
    [node],
    observation([node], {
      tools: [
        {
          name: 'node',
          files: ['~/.config/mise/config.toml', handspikeMiseFile],
          source: '~/.config/mise/config.toml',
          requested: null,
          met: false,
          prunable: [],
        },
      ],
    }),
  );
  expect(changes).toMatchObject([
    {
      hold: miseOverrideHold('~/.config/mise/config.toml'),
      detail: expect.stringContaining('~/.config/mise/config.toml asks for node'),
    },
  ]);
  expect(miseOverrideHold('~/.config/mise/config.toml')).toBe(
    'packages:mise:override:~/.config/mise/config.toml',
  );
});

test('a change waits for write access to mise’s folders', async () => {
  const jq = tool({ name: 'jq' });
  const changes = await plan('debian', [node, jq], observation([node, jq], { writable: false }));
  expect(changes.map((change) => [change.op?.id, change.hold])).toEqual([
    ['packages.item:mise:jq', 'packages:mise:write-access'],
  ]);
});

test('latest plans an upgrade when mise reports one, and a pin moved off its entry plans again', async () => {
  const latest = tool({ name: 'node', version: 'latest' });
  const outdated = observation([latest], {
    rows: [
      {
        manager: 'mise',
        name: 'node',
        versions: ['22.4.1'],
        reason: 'direct',
        outdated: true,
        declared: true,
        installedByHandspike: false,
      },
    ],
    tools: [
      {
        name: 'node',
        files: [handspikeMiseFile],
        source: handspikeMiseFile,
        requested: 'latest',
        met: true,
        prunable: [],
      },
    ],
    checks: [{ item: latest, versions: ['22.4.1'], installedByHandspike: false }],
  });
  expect((await plan('debian', [latest], outdated)).map((change) => change.action)).toEqual([
    'update',
  ]);
  const unmet = observation([node], {
    tools: [
      {
        name: 'node',
        files: [handspikeMiseFile],
        source: handspikeMiseFile,
        requested: '22',
        met: false,
        prunable: [],
      },
    ],
  });
  expect((await plan('debian', [node], unmet)).map((change) => change.op?.id)).toEqual([
    'packages.item:mise:node',
  ]);
});

test('absent plans a removal while the entry or a prunable version remains, and holds for another file', async () => {
  const gone = tool({ name: 'node', state: 'absent' });
  const removing = await plan('debian', [gone], observation([gone]));
  expect(removing.map((change) => [change.op?.id, change.action, change.hold])).toEqual([
    ['packages.item:mise:node', 'remove', undefined],
  ]);
  const settled = observation([gone], { checks: [], tools: [] });
  expect(await plan('debian', [gone], settled)).toEqual([]);
  const other = observation([gone], {
    checks: [],
    tools: [
      {
        name: 'node',
        files: ['~/.config/mise/conf.d/aa.toml'],
        source: '~/.config/mise/conf.d/aa.toml',
        requested: null,
        met: false,
        prunable: [],
      },
    ],
  });
  expect((await plan('debian', [gone], other)).map((change) => change.hold)).toEqual([
    miseOverrideHold('~/.config/mise/conf.d/aa.toml'),
  ]);
});

test('a refused mise record is retired from its operation identity alone', async () => {
  const changes = await plan(
    'debian',
    [],
    observation([], { checks: [], markers: ['packages.item:mise:npm:prettier'] }),
  );
  expect(changes.map((change) => change.op?.id)).toEqual(['packages.item:mise:npm:prettier']);
  expect(changes[0]?.op?.inputs).toEqual({
    retire: true,
    item: { manager: 'mise', name: 'npm:prettier', state: 'present' },
  });
});

const deb = (fields: Partial<AptItem> & { name: string }): AptItem =>
  aptItem.parse({ manager: 'apt', state: 'present', ...fields });
const curl = deb({ name: 'curl' });

type AptData = NonNullable<PackageObservation['apt']>;
type AptRowData = AptData['rows'][number];

const aptRow = (name: string, fields: Partial<AptRowData> = {}): AptRowData => ({
  manager: 'apt',
  name,
  architecture: 'arm64',
  versions: ['1.0-1'],
  reason: 'direct',
  outdated: false,
  held: false,
  declared: true,
  installedByHandspike: false,
  ...fields,
});

/** A Linux observation, current for `items`, with apt settled for curl unless `apt` says else. */
function aptObservation(items: PackageItem[], apt: Partial<AptData> | null = {}) {
  const outcome = observation(items, null).get('packages');
  const data = packageObservation.parse(outcome?.status === 'captured' ? outcome.data : undefined);
  if (apt !== null) {
    data.apt = {
      installed: true,
      refreshedAt: '2026-12-15T23:48:40.000Z',
      interrupted: false,
      rows: [aptRow('curl')],
      held: [],
      removals: [],
      selection: selectionDigest({ inventory: true, items }, 'apt'),
      checks: [{ item: curl, versions: ['1.0-1'], installedByHandspike: false }],
      markers: [],
      ...apt,
    };
  }
  return new Map<string, CaptureOutcome>([
    ['packages', { provider: 'packages', status: 'captured', summary: '', data }],
  ]);
}

const planned = (changes: Awaited<ReturnType<typeof plan>>) =>
  changes.map((change) => [change.op?.id, change.action, change.hold]);

test('an apt package that is installed and checked needs no operation, and a missing one installs', async () => {
  expect(await plan('debian', [curl], aptObservation([curl]))).toEqual([]);
  const jq = deb({ name: 'jq' });
  expect(planned(await plan('debian', [curl, jq], aptObservation([curl, jq])))).toEqual([
    ['packages.item:apt:jq', 'install', undefined],
  ]);
  // An installed package Handspike does not check yet is taken under management.
  expect(planned(await plan('debian', [curl], aptObservation([curl], { checks: [] })))).toEqual([
    ['packages.item:apt:curl', 'update', undefined],
  ]);
  // A newer version installed outside Handspike is not drift and plans nothing.
  expect(
    await plan(
      'debian',
      [curl],
      aptObservation([curl], { rows: [aptRow('curl', { versions: ['2.0-1'] })] }),
    ),
  ).toEqual([]);
});

test('latest upgrades a package the index offers a newer version of, or whose update is unknown', async () => {
  const latest = deb({ name: 'curl', version: 'latest' });
  const checks = [{ item: latest, versions: ['1.0-1'], installedByHandspike: false }];
  expect(await plan('debian', [latest], aptObservation([latest], { checks }))).toEqual([]);
  expect(
    planned(
      await plan(
        'debian',
        [latest],
        aptObservation([latest], { checks, rows: [aptRow('curl', { outdated: true })] }),
      ),
    ),
  ).toEqual([['packages.item:apt:curl', 'update', undefined]]);
  const { outdated: _unknown, ...unknownRow } = aptRow('curl');
  expect(
    planned(
      await plan(
        'debian',
        [latest],
        aptObservation([latest], { checks, refreshedAt: null, rows: [unknownRow] }),
      ),
    ),
  ).toEqual([['packages.item:apt:curl', 'update', undefined]]);
});

test('an absence removes an installed package, and holds one whose removal takes others or that apt refuses', async () => {
  const gone = deb({ name: 'curl', state: 'absent' });
  expect(
    planned(
      await plan(
        'debian',
        [gone],
        aptObservation([gone], { checks: [], removals: [{ name: 'curl', others: [] }] }),
      ),
    ),
  ).toEqual([['packages.item:apt:curl', 'remove', undefined]]);
  const dependents = await plan(
    'debian',
    [gone],
    aptObservation([gone], { checks: [], removals: [{ name: 'curl', others: ['wget', 'git'] }] }),
  );
  expect(planned(dependents)).toEqual([
    ['packages.item:apt:curl', 'remove', aptHolds.removes(['wget', 'git'])],
  ]);
  expect(aptHolds.removes(['wget', 'git'])).toBe('packages:apt:removes:wget,git');
  expect(dependents[0]?.detail).toBe('removing curl would also remove wget, git');
  expect(
    planned(
      await plan(
        'debian',
        [gone],
        aptObservation([gone], { checks: [], removals: [{ name: 'curl', others: null }] }),
      ),
    ),
  ).toEqual([['packages.item:apt:curl', 'remove', aptHolds.removalRefused]]);
  // Removed, with only configuration files kept: settled.
  expect(await plan('debian', [gone], aptObservation([gone], { checks: [], rows: [] }))).toEqual(
    [],
  );
});

test('a held package is held when its item needs a change, naming the hold, and left alone otherwise', async () => {
  const latest = deb({ name: 'curl', version: 'latest' });
  const rows = [aptRow('curl', { held: true, outdated: true })];
  const held = [{ name: 'curl', architecture: 'arm64' }];
  expect(
    planned(await plan('debian', [latest], aptObservation([latest], { rows, held, checks: [] }))),
  ).toEqual([['packages.item:apt:curl', 'update', aptHolds.held('curl')]]);
  expect(aptHolds.held('curl')).toBe('packages:apt:hold:curl');
  expect(await plan('debian', [curl], aptObservation([curl], { rows, held }))).toEqual([]);
});

test('a hold on a package dpkg lists as not installed holds its install, naming the hold', async () => {
  const jq = deb({ name: 'jq' });
  const held = [{ name: 'jq', architecture: 'arm64' }];
  expect(planned(await plan('debian', [jq], aptObservation([jq], { held, checks: [] })))).toEqual([
    ['packages.item:apt:jq', 'install', aptHolds.held('jq')],
  ]);
  const gone = deb({ name: 'jq', state: 'absent' });
  expect(await plan('debian', [gone], aptObservation([gone], { held, checks: [] }))).toEqual([]);
});

test('an interrupted dpkg holds every apt change', async () => {
  const jq = deb({ name: 'jq' });
  const gone = deb({ name: 'curl', state: 'absent' });
  const changes = await plan(
    'debian',
    [gone, jq],
    aptObservation([gone, jq], {
      interrupted: true,
      checks: [],
      removals: [{ name: 'curl', others: [] }],
    }),
  );
  expect(changes.map((change) => change.hold)).toEqual([
    aptHolds.interrupted,
    aptHolds.interrupted,
  ]);
});

const unfinished = (name: string, state: string, reinstall?: true) => ({
  name,
  architecture: 'arm64',
  state,
  version: '1.0-1',
  ...(reinstall && { reinstall }),
});

test('one unfinished package, declared or not, holds every apt change and names its repair', async () => {
  const jq = deb({ name: 'jq' });
  const gone = deb({ name: 'curl', state: 'absent' });
  const changes = await plan(
    'debian',
    [gone, jq],
    aptObservation([gone, jq], {
      checks: [],
      removals: [{ name: 'curl', others: [] }],
      unfinished: [unfinished('broken', 'half-configured')],
    }),
  );
  expect(changes).toHaveLength(2);
  for (const { hold } of changes) {
    expect(hold).toMatch(/^packages:update:.*broken 1\.0-1 .*sudo dpkg --configure -a/u);
  }
  // Work that changes no package is no apt change.
  const adopted = await plan(
    'debian',
    [curl],
    aptObservation([curl], { checks: [], unfinished: [unfinished('broken', 'unpacked')] }),
  );
  expect(planned(adopted)).toEqual([['packages.item:apt:curl', 'update', undefined]]);
});

test('an unfinished package meets no declaration, even one the Agent already checks', async () => {
  const observed = aptObservation([curl], {
    unfinished: [unfinished('curl', 'half-configured')],
  });
  expect((await plan('debian', [curl], observed))[0]?.hold).toContain('curl 1.0-1');
});

test('an absence may remove the one unfinished package unless dpkg wants it unpacked again', async () => {
  const gone = deb({ name: 'curl', state: 'absent' });
  const holdWith = async (...packages: ReturnType<typeof unfinished>[]) =>
    (
      await plan(
        'debian',
        [gone],
        aptObservation([gone], {
          checks: [],
          removals: [{ name: 'curl', others: [] }],
          unfinished: packages,
        }),
      )
    )[0]?.hold;
  expect(await holdWith(unfinished('curl', 'unpacked'))).toBeUndefined();
  expect(await holdWith(unfinished('curl', 'half-installed'))).toBeUndefined();
  expect(await holdWith(unfinished('curl', 'half-installed', true))).toContain(
    '--reinstall curl=1.0-1',
  );
  expect(await holdWith(unfinished('curl', 'unpacked'), unfinished('other', 'unpacked'))).toContain(
    'other 1.0-1',
  );
});

test('a Node without apt holds present apt items as apt not present, on Linux or a Mac', async () => {
  const gone = deb({ name: 'jq', state: 'absent' });
  const absent = { installed: false, refreshedAt: null, rows: [], checks: [] };
  for (const os of ['debian', 'darwin'] as const) {
    const changes = await plan(os, [curl, gone], aptObservation([curl, gone], absent));
    expect(planned(changes)).toEqual([['packages.item:apt:curl', 'install', aptHolds.notPresent]]);
  }
});

test('apt work waits for an Agent that reports apt, and for a current capture of its selection', async () => {
  expect(planned(await plan('debian', [curl], aptObservation([curl], null)))).toEqual([
    ['packages.item:apt:curl', 'install', aptReportHold],
  ]);
  const skipped = new Map<string, CaptureOutcome>([
    ['packages', { provider: 'packages', status: 'skipped', summary: 'does not apply to debian' }],
  ]);
  expect((await plan('debian', [curl], skipped)).map((change) => change.hold)).toEqual([
    aptReportHold,
  ]);
  const jq = deb({ name: 'jq' });
  expect((await plan('debian', [curl, jq], aptObservation([curl]))).map((c) => c.hold)).toEqual([
    'a current package capture',
    'a current package capture',
  ]);
});

test('a withdrawn apt item, or a refused record, retires its check without running apt', async () => {
  const changes = await plan(
    'debian',
    [],
    aptObservation([], { markers: ['packages.item:apt:libc6:i386'] }),
  );
  expect(changes.map((change) => [change.op?.id, change.detail])).toEqual([
    ['packages.item:apt:curl', 'retire the check of apt curl'],
    ['packages.item:apt:libc6:i386', 'retire the check of apt libc6:i386'],
  ]);
  expect(changes[1]?.op?.inputs).toEqual({
    retire: true,
    item: { manager: 'apt', name: 'libc6:i386', state: 'present' },
  });
});

test('a preferred Debian candidate outside the range is held with versions, an eligible one is planned once', async () => {
  const item = deb({ name: 'curl', version: '>=18 <19' });
  const result = (candidate: string, installed = '18.1') =>
    plan(
      'debian',
      [item],
      aptObservation([item], {
        checks: [{ item, versions: [installed], installedByHandspike: true }],
        rows: [
          aptRow('curl', { versions: [installed], candidate, outdated: candidate !== installed }),
        ],
      }),
    );
  expect((await result('19'))[0]).toMatchObject({
    hold: expect.stringContaining('19 is outside >=18 <19'),
    detail: expect.stringContaining('18.1'),
  });
  expect(planned(await result('18.2'))).toEqual([['packages.item:apt:curl', 'update', undefined]]);
  expect(await result('18.2', '18.2')).toEqual([]);
});

test('a tracked short mise range plans its eligible patch and holds an inconclusive lookup', async () => {
  const changes = (update: NonNullable<MiseData['rows'][number]['update']>) =>
    plan(
      'debian',
      [node],
      observation([node], {
        rows: [
          {
            manager: 'mise',
            name: 'node',
            versions: ['22.4.1'],
            reason: 'direct',
            outdated: true,
            declared: true,
            installedByHandspike: true,
            update,
          },
        ],
      }),
    );
  expect(planned(await changes({ status: 'eligible', target: '22.4.2' }))).toEqual([
    ['packages.item:mise:node', 'update', undefined],
  ]);
  expect((await changes({ status: 'unknown', reason: 'lookup failed' }))[0]?.hold).toBe(
    'packages:update:lookup failed',
  );
  expect(await changes({ status: 'held', reason: '23 outside 22' })).toEqual([]);
});

test('a mise downgrade or empty selection waits before apply when the installed tool cannot meet the range', async () => {
  const locked = tool({ name: 'node', version: '>=18 <19' });
  const seen = observation([locked], {
    rows: [
      {
        manager: 'mise',
        name: 'node',
        versions: ['22.4.1'],
        reason: 'direct',
        outdated: true,
        declared: true,
        installedByHandspike: false,
        candidate: '23.0.0',
        update: { status: 'held', reason: 'mise candidate 23.0.0 is outside >=18 <19' },
      },
    ],
  });
  expect((await plan('debian', [locked], seen))[0]?.hold).toContain('outside >=18 <19');
});

test('initial mise adoption holds when only a project has the age-excluded release', async () => {
  const seen = observation([node], {
    tools: [],
    checks: [],
    rows: [
      {
        manager: 'mise',
        name: 'node',
        versions: ['22.4.1'],
        reason: 'unknown',
        declared: true,
        installedByHandspike: false,
        update: { status: 'held', reason: 'minimum release age excludes 22.4.1' },
      },
    ],
  });
  expect((await plan('debian', [node], seen))[0]?.hold).toContain('minimum release age');
});

test('a native apt alias holds both declarations and withdraws the old grant without blocking a foreign package', async () => {
  const bare = { ...deb({ name: 'example', version: '>=18 <19' }), autoUpdate: true };
  const native = deb({ name: 'example:arm64', version: '18.1' });
  const foreign = { ...deb({ name: 'example:armhf', version: 'latest' }), autoUpdate: true };
  const items = [bare, native, foreign];
  const changes = await plan(
    'debian',
    items,
    aptObservation(items, {
      native: 'arm64',
      checks: [],
      rows: [aptRow('example', { versions: ['18.1'], candidate: '18.2' })],
    }),
  );
  expect(changes.filter((c) => c.hold).map((c) => c.item)).toEqual(['example', 'example:arm64']);
  expect(changes.find((c) => c.item === 'example')?.hold).toContain('example:arm64');
  expect(changes[0]?.op?.inputs).toMatchObject({ items: [foreign] });
});

test('operator changes and automatic grants protect the same other apt pins', async () => {
  const cli = { ...deb({ name: 'example-cli', version: '>=18 <19' }), autoUpdate: true };
  const pin = deb({ name: 'libexample', version: '18.1' });
  const equal = deb({ name: 'libother', version: '=3' });
  const items = [cli, pin, equal];
  const changes = await plan(
    'debian',
    items,
    aptObservation(items, { native: 'arm64', checks: [], rows: [] }),
  );
  const aptPins = ['libexample', 'libother'];
  expect(changes.find((c) => c.item === 'example-cli')?.op?.inputs).toEqual({
    ...deb({ name: 'example-cli', version: '>=18 <19' }),
    aptPins,
  });
  expect(changes[0]?.op?.inputs).toMatchObject({ items: [{ ...cli, aptPins }] });
  expect(changes.find((c) => c.item === 'libexample')?.op?.inputs).toMatchObject({
    aptPins: ['libother'],
  });
});

test('the update policy carries the permission of every other declared apt package, and an apply their ranges', async () => {
  const cli = { ...deb({ name: 'example-cli', version: '>=18 <19' }), autoUpdate: true };
  const items = [
    cli,
    { ...deb({ name: 'libauto', version: 'latest' }), autoUpdate: true },
    deb({ name: 'libranged', version: '>=3 <4' }),
    deb({ name: 'liblatest', version: 'latest' }),
    deb({ name: 'libany' }),
    deb({ name: 'libpinned', version: '18.1' }),
    deb({ name: 'libgone', state: 'absent' }),
  ];
  const changes = await plan(
    'debian',
    items,
    aptObservation(items, { native: 'arm64', checks: [], rows: [aptRow('libgone')] }),
  );
  expect(changes[0]?.op?.inputs).toMatchObject({
    aptPeers: [
      { name: 'example-cli', within: '>=18 <19' },
      { name: 'libany' },
      { name: 'libauto', within: 'latest' },
      { name: 'libgone' },
      { name: 'liblatest' },
      { name: 'libranged' },
    ],
  });
  expect(changes[0]?.detail).toContain(
    'hold an apt upgrade that would change libany, libgone, liblatest, libranged',
  );
  expect(changes.find((c) => c.item === 'example-cli')?.op?.inputs).toMatchObject({
    aptPins: ['libpinned'],
    aptPeers: [{ name: 'libranged', within: '>=3 <4' }],
  });
  expect(changes.find((c) => c.item === 'libranged')?.op?.inputs).toMatchObject({
    aptPeers: [{ name: 'example-cli', within: '>=18 <19' }],
  });
  expect(changes.find((c) => c.item === 'libgone')?.op?.inputs).not.toHaveProperty('aptPeers');
});

test('no apply of another package may move an apt package that changes the network, whatever its version', async () => {
  const items = [
    deb({ name: 'app', version: '>=1 <2' }),
    deb({ name: 'libranged', version: '>=3 <4' }),
    deb({ name: 'ufw', version: '>=1 <2' }),
    deb({ name: 'nftables', version: 'latest' }),
    deb({ name: 'openvpn' }),
    { ...deb({ name: 'example-vpn', version: '>=1 <2' }), changesNetwork: true },
  ];
  const changes = await plan('debian', items, aptObservation(items, { checks: [], rows: [] }));
  const peersOf = (name: string) => changes.find((c) => c.item === name)?.op?.inputs;
  expect(peersOf('app')).toMatchObject({
    aptPeers: [
      { name: 'example-vpn' },
      { name: 'libranged', within: '>=3 <4' },
      { name: 'nftables' },
      { name: 'openvpn' },
      { name: 'ufw' },
    ],
  });
  // Its own operation is approved as a network change, and can still move the others in their ranges.
  expect(peersOf('ufw')).toMatchObject({
    aptPeers: expect.arrayContaining([{ name: 'app', within: '>=1 <2' }]),
  });
});

test('no removal may bring in a package that changes the network, while a range or a pin never stops one', async () => {
  const gone = deb({ name: 'fw-a', state: 'absent' });
  const items = [
    gone,
    deb({ name: 'libranged', version: '>=3 <4' }),
    deb({ name: 'libpinned', version: '18.1' }),
    deb({ name: 'ufw' }),
    { ...deb({ name: 'example-vpn', version: '1' }), changesNetwork: true },
  ];
  const changes = await plan(
    'debian',
    items,
    aptObservation(items, {
      checks: [],
      removals: [{ name: 'fw-a', others: [] }],
      rows: [aptRow('fw-a')],
    }),
  );
  expect(changes.find((c) => c.item === 'fw-a')?.op?.inputs).toEqual({
    ...gone,
    aptPeers: [{ name: 'example-vpn' }, { name: 'ufw' }],
  });
});

test('a policy that upgrades no apt package keeps the shape it had', async () => {
  const items = [{ ...node, autoUpdate: true }, deb({ name: 'libranged', version: '>=3 <4' })];
  const changes = await plan('debian', items, aptObservation(items, { checks: [], rows: [] }));
  expect(changes[0]?.op?.inputs).not.toHaveProperty('aptPeers');
});
