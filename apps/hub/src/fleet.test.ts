import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { readBrew } from '../../../examples/inventory/recipes/native.js';
import { definitionOf, readSchedules, select } from './fleet.js';

const nodes = {
  'node-a': { account: 'user', os: 'darwin', tags: ['dev'] },
  'node-b': { account: 'builder', os: 'linux', tags: ['dev'] },
  'node-c': { account: 'service', os: 'linux', tags: [] },
};
test('the recipe selects installations and supplies only the groups selected on each', () => {
  const groups = {
    build: { input: 3, on: { nodes: ['node-b'] } },
    common: { input: 1 },
    mac: { input: 2, on: { os: 'darwin' } },
  };
  const fleet = { nodes, recipes: { sample: { groups, on: { tagsAny: ['dev'] } } } };
  expect(select(fleet, 'sample').map((t) => [t.node, t.groups])).toEqual([
    ['node-a', { common: 1, mac: 2 }],
    ['node-b', { build: 3, common: 1 }],
  ]);
  for (const on of [{ nodes: ['node-d'] }, { tagsAny: [] }, { typo: 'dev' }]) {
    expect(() => select({ nodes, recipes: { sample: { groups, on } } }, 'sample')).toThrow();
  }
});

test('the access parts of the fleet file change nothing for recipes, even when they are wrong', () => {
  const recipes = { sample: { groups: { common: { input: 1 } } } };
  const plain = select({ nodes, recipes }, 'sample');
  const access = { ...nodes, 'node-a': { ...nodes['node-a'], ssh: 'broken' } };
  expect(select({ devices: 'broken', nodes: access, recipes }, 'sample')).toEqual(plain);
});

test('a schedule can name its Nodes, which is no part of what starts it afresh', async () => {
  const fleet = makeScratchDirectory('schedules');
  const read = async (change: object, other = {}) => {
    const nightly = { daily: '03:00', run: { task: 'update' }, ...change };
    const recipes = { other: { groups: {} }, sample: { groups: {}, schedules: { nightly } } };
    const config = { nodes, recipes: { ...recipes, ...other }, timeZone: 'UTC' };
    writeFileSync(join(fleet, 'fleet.json'), JSON.stringify(config));
    return readSchedules({ fleet });
  };
  const plain = await read({});
  const named = await read({ on: { nodes: ['node-a'] } });
  expect(plain.schedules[0]!.nodes).toBeUndefined();
  expect(named.schedules[0]!.nodes).toEqual(['node-a']);
  expect(definitionOf(named.schedules[0]!)).toBe(definitionOf(plain.schedules[0]!));
  // A missing Node makes only the entry of its recipe invalid, as in any selector.
  expect((await read({ on: { nodes: ['node-d'] } })).invalid).toEqual(new Set(['sample']));
  for (const on of [{}, { nodes: [] }, { tagsAny: ['dev'] }, { nodes: ['node-a'], os: 'linux' }]) {
    // eslint-disable-next-line no-await-in-loop
    await expect(read({ on })).rejects.toThrow();
  }
});

const data: Record<string, string> = {
  'info --json=v2 --installed': JSON.stringify({ casks: [], formulae: [] }),
  'list --cask --full-name': '',
  'list --cask --pinned --versions': '',
  'list --formula --full-name': 'example/local/tool',
  'list --formula --pinned --versions': 'tool 0.9',
  'list --formula --versions': 'tool 1.0 0.9',
  'outdated --json=v2 --greedy-auto-updates': JSON.stringify({
    casks: [],
    formulae: [
      { current_version: '2.0', name: 'example/local/tool', pinned: true, pinned_version: '1.0' },
    ],
  }),
  tap: 'example/local',
};
const selection = [
  { formulae: ['example/local/tool', 'other'], taps: ['example/local', 'other/tap'] },
];
test('independent version evidence, tap presence and a pinned newer offer', async () => {
  const result = await readBrew(selection, {
    read: async (args) => data[args.join(' ')],
  });
  expect(result.coverage).toBe('complete');
  expect(result.rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        candidate: '2.0',
        name: 'example/local/tool',
        offer: 'available',
        pinned: '1.0',
        reason: 'Homebrew pin',
        versions: ['1.0', '0.9'],
      }),
      expect.objectContaining({ installed: true, name: 'example/local', versions: [] }),
      expect.objectContaining({ installed: false, name: 'other/tap', versions: [] }),
      expect.objectContaining({ installed: false, name: 'other', selected: true }),
    ]),
  );
});
const read = async (args: string[]) => (args[0] === 'outdated' ? undefined : data[args.join(' ')]);
test('unavailable offer data preserves installed rows, while conflicting lists never imply absence', async () => {
  const current = await readBrew(selection, { read });
  expect(current.coverage).toBe('complete');
  expect(current.rows.find((row) => row.name === 'example/local/tool')).toMatchObject({
    installed: true,
    offer: 'unknown',
    pinned: '0.9',
  });
  const broken = await readBrew(selection, {
    read: async (args) => (args.includes('--versions') ? '' : read(args)),
  });
  expect(broken.coverage).toBe('partial');
  expect(broken.rows.some((row) => row.kind === 'formula' && !row.installed)).toBe(false);
  expect((await readBrew([], { read: async () => '' })).coverage).toBe('complete');
});

test('missing Homebrew is distinct from an empty prefix', async () => {
  expect(await readBrew(selection, null)).toMatchObject({
    coverage: 'partial',
    note: expect.stringContaining('Homebrew not found'),
    rows: [],
  });
  expect(await readBrew([], { read: async () => '' })).toMatchObject({
    coverage: 'complete',
    rows: [],
  });
});

const casks: Record<string, string> = {
  ...data,
  'info --json=v2 --installed': JSON.stringify({
    casks: [
      {
        artifacts: [{ binary: ['tool'] }],
        auto_updates: true,
        outdated: false,
        token: 'tool',
        version: '2.0',
      },
      {
        artifacts: [{ app: ['Self.app'] }],
        auto_updates: true,
        outdated: false,
        token: 'self',
        version: '2.0',
      },
      { artifacts: [], outdated: false, token: 'held', version: '1.2' },
    ],
    formulae: [],
  }),
  'list --cask --full-name': 'example/local/tool\nheld\nrolling\nself',
  'list --cask --pinned --versions': 'held 1.2',
  'list --cask --versions': 'tool 1.0\nheld 1.2\nrolling latest\nself 1.0',
  'outdated --json=v2 --greedy-auto-updates': JSON.stringify({
    casks: [
      { current_version: '2.0', name: 'tool' },
      { current_version: '2.0', name: 'self' },
    ],
    formulae: [],
  }),
};
test('casks on any platform use their own versions, pins and comparable offers', async () => {
  const result = await readBrew([{ casks: ['example/local/tool'] }], {
    read: async (args) => casks[args.join(' ')],
  });
  expect(result.coverage).toBe('complete');
  const rows = new Map(result.rows.map((r) => [r.key, r]));
  expect(rows.get('cask:example/local/tool')).toMatchObject({
    candidate: '2.0',
    installed: true,
    offer: 'available',
    pinned: undefined,
    selected: true,
    versions: ['1.0'],
  });
  expect(rows.get('cask:held')).toMatchObject({
    offer: 'current',
    pinned: '1.2',
    reason: 'Homebrew pin',
  });
  expect(rows.get('formula:example/local/tool')).toMatchObject({
    pinned: '0.9',
    versions: ['1.0', '0.9'],
  });
  for (const key of ['cask:rolling', 'cask:self']) {
    expect(rows.get(key)).toMatchObject({
      candidate: undefined,
      offer: 'unknown',
      offerCheckedAt: undefined,
    });
  }
  const failed = await readBrew([], {
    read: async (args) => (args[0] === 'outdated' ? undefined : casks[args.join(' ')]),
  });
  expect(failed.rows.find((r) => r.key === 'cask:held')).toMatchObject({
    offer: 'unknown',
    pinned: '1.2',
    reason: 'Homebrew pin',
  });
});

test('a stalled offer query cannot discard installed versions', async () => {
  const result = await readBrew(
    selection,
    {
      read: async (args) =>
        args[0] === 'outdated' ? Promise.withResolvers<string>().promise : data[args.join(' ')],
    },
    50,
  );
  expect(result.coverage).toBe('complete');
  expect(result.rows.find((r) => r.installed && r.kind === 'formula')).toMatchObject({
    offer: 'unknown',
    offerCheckedAt: undefined,
    versions: ['1.0', '0.9'],
  });
}, 2000);

test.each(['latest', 'missing', 'unavailable', '1.0'])(
  'numbered cask receipt with %s definition and no listed updates',
  async (version) => {
    const listing: Record<string, string | undefined> = {
      ...data,
      'info --json=v2 --installed':
        version === 'unavailable'
          ? undefined
          : JSON.stringify({
              casks:
                version === 'missing'
                  ? []
                  : [{ artifacts: [], outdated: false, token: 'app', version }],
              formulae: [],
            }),
      'list --cask --full-name': 'example/local/app',
      'list --cask --versions': 'app 1.0',
    };
    const result = await readBrew([], { read: async (args) => listing[args.join(' ')] });
    expect(result.coverage).toBe('complete');
    const app = result.rows.find((r) => r.kind === 'cask');
    expect(app?.versions).toEqual(['1.0']);
    expect(app?.offer).toBe(version === '1.0' ? 'current' : 'unknown');
    expect(Boolean(app?.offerCheckedAt)).toBe(version === '1.0');
    expect(app?.candidate).toBeUndefined();
    expect(result.rows.find((r) => r.kind === 'formula')?.candidate).toBe('2.0');
  },
);

test('a prefix without casks never lists cask versions, which needs a Caskroom', async () => {
  const calls: string[] = [];
  const result = await readBrew([], {
    read: async (args) => {
      calls.push(args.join(' '));
      return data[args.join(' ')];
    },
  });
  expect(result.coverage).toBe('complete');
  expect(calls).not.toContain('list --cask --versions');
});

test('a formula that Homebrew leaves out of its metadata has an unknown offer', async () => {
  const listing: Record<string, string> = {
    ...data,
    'info --json=v2 --installed': JSON.stringify({
      casks: [],
      formulae: [{ full_name: 'seen', outdated: false }],
    }),
    'list --formula --full-name': 'seen\nexample/untrusted/tool',
    'list --formula --pinned --versions': '',
    'list --formula --versions': 'seen 1.0\ntool 1.0',
    'outdated --json=v2 --greedy-auto-updates': JSON.stringify({ casks: [], formulae: [] }),
  };
  const { rows } = await readBrew([], { read: async (args) => listing[args.join(' ')] });
  const offers = new Map(rows.map((r) => [r.name, r.offer]));
  expect(offers.get('seen')).toBe('current');
  expect(offers.get('example/untrusted/tool')).toBe('unknown');
});
