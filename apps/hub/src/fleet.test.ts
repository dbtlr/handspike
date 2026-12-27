import { expect, test } from 'vite-plus/test';

import { readBrew } from '../../../examples/inventory/recipes/native.js';
import { select } from './fleet.js';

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

const data: Record<string, string> = {
  'list --formula --full-name': 'example/local/tool',
  'list --formula --pinned': 'tool',
  'list --formula --versions': 'tool 1.0 0.9',
  'outdated --json=v2': JSON.stringify({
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
    mac: false,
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
  const current = await readBrew(selection, { mac: false, read });
  expect(current.coverage).toBe('complete');
  expect(current.rows.find((row) => row.name === 'example/local/tool')).toMatchObject({
    installed: true,
    offer: 'unknown',
  });
  const broken = await readBrew(selection, {
    mac: false,
    read: async (args) => (args.includes('--versions') ? '' : read(args)),
  });
  expect(broken.coverage).toBe('partial');
  expect(broken.rows.some((row) => row.kind === 'formula' && !row.installed)).toBe(false);
  expect((await readBrew([], { mac: false, read: async () => '' })).coverage).toBe('complete');
});

test('missing Homebrew is distinct from an empty prefix', async () => {
  expect(await readBrew(selection, null)).toMatchObject({
    coverage: 'partial',
    note: expect.stringContaining('Homebrew not found'),
    rows: [],
  });
  expect(await readBrew([], { mac: true, read: async () => '' })).toMatchObject({
    coverage: 'complete',
    rows: [],
  });
});
