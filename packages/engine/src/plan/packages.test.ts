import { expect, test } from 'vite-plus/test';

import type { CaptureOutcome } from '../capture/types.js';
import type { Host } from '../fleet/schema.js';
import type { Composed } from '../layers/compose.js';
import { handspikeMiseFile } from '../packages/mise.js';
import { brewItem, miseItem } from '../packages/schema.js';
import type { MiseItem, PackageItem, PackageObservation } from '../packages/schema.js';
import { selectionDigest } from '../packages/selection.js';
import { miseOverrideHold, miseReportHold, packagesPlanner } from './packages.js';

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
  ({ host: host(os), packages: { setup: {}, inventory, items } }) as unknown as Composed;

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
