import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test, vi } from 'vite-plus/test';

import { repositories } from '../../../examples/inventory/recipes/apt-repository.js';
import { setup } from './apt.fixture.js';

const oldKey = 'A'.repeat(40);
const newKey = 'B'.repeat(40);
const keys = (body: string) =>
  `-----BEGIN PGP PUBLIC KEY BLOCK-----\n\n${body}\n-----END PGP PUBLIC KEY BLOCK-----\n`;
const tools = {
  architectures: ['arm64'],
  components: ['main'],
  keys: keys('YWJj'),
  name: 'tools',
  suite: 'stable',
  uri: 'https://example.com/tools',
};
const groups = (source = tools) => ({ base: { packages: ['tool'], sources: [source] } });
const request = { handBack: false, managed: {} };

function fixture() {
  const root = makeScratchDirectory('sources');
  const parts = join(root, 'parts');
  mkdirSync(parts);
  const file = join(parts, 'handspike-tools.sources');
  const host = {
    architectures: async () => ['arm64'],
    configured: async () => '',
    fingerprints: async (block: string) => (block === tools.keys ? [oldKey] : [newKey]),
    owner: statSync(parts).uid,
    parts,
    records: join(root, 'records'),
    refresh: async () => true,
  };
  const { change, calls, task } = setup(
    { packages: [['tool', 'arm64', 'install ok installed', '1.0']] },
    host,
  );
  const preview = async (source = tools, managed = {}) => {
    const result = await change(groups(source), { ...request, managed });
    if (result.kind !== 'planned') {
      throw new Error(JSON.stringify(result));
    }
    return result.steps;
  };
  return { calls, change, file, host, preview, root, task };
}

test('the first plan reviews only the scoped source, without reading package candidates or writing keys', async () => {
  const { preview, root, host, calls } = fixture();
  const steps = await preview();
  expect(steps).toMatchObject([
    {
      action: 'source',
      before: { active: null, verified: null },
      key: 'source/tools',
      privileged: true,
      proposed: {
        added: [oldKey],
        architectures: ['arm64'],
        components: ['main'],
        digest: expect.stringMatching(/^[a-f0-9]{64}$/u),
        fingerprints: [oldKey],
        removed: [],
        suite: 'stable',
        uri: tools.uri,
      },
    },
  ]);
  expect(JSON.stringify(steps)).not.toContain('PGP PUBLIC');
  expect(readdirSync(host.parts)).toEqual([]);
  expect(readdirSync(root)).toEqual(['parts']);
  expect(calls).toEqual([]);
});

const rotated = { ...tools, keys: keys('ZGVm') };
test('apply uses reviewed bytes and a separate plan for rotation, never a package transaction', async () => {
  const { change, preview, file, host } = fixture();
  const reviewed = await preview();
  expect(await change(groups(rotated), { ...request, reviewed })).toEqual({ kind: 'stale' });
  expect(readdirSync(host.parts)).toEqual([]);
  const result = await change(groups(), { ...request, reviewed });
  expect(result).toMatchObject({
    kind: 'applied',
    results: [{ key: 'source/tools', outcome: 'verified' }],
  });
  expect(readFileSync(file, 'utf8')).toContain(
    'Signed-By:\n -----BEGIN PGP PUBLIC KEY BLOCK-----\n .\n YWJj\n',
  );
  expect(await preview(rotated)).toMatchObject([
    {
      before: { active: { fingerprints: [oldKey] }, verified: { fingerprints: [oldKey] } },
      proposed: { added: [newKey], removed: [oldKey] },
    },
  ]);
});

test('a failed first refresh permits reviewed corrections but a failed rotation keeps the verified location', async () => {
  const { preview, host, change, task, file } = fixture();
  const apply = async (source = tools) =>
    change(groups(source), { ...request, reviewed: await preview(source) });
  host.refresh = async () => false;
  const initial = await preview();
  expect(await apply()).toMatchObject({
    results: [{ outcome: 'failed', reason: expect.stringContaining('Source active') }],
  });
  const corrected = { ...tools, suite: 'any-version' };
  const retry = await preview(corrected);
  expect(retry).toMatchObject([
    {
      before: { active: { suite: 'stable' }, pending: expect.any(String), verified: null },
      proposed: { suite: 'any-version' },
    },
  ]);
  expect(await change(groups(), { ...request, reviewed: initial })).toEqual({ kind: 'stale' });
  expect(await change({}, request)).toMatchObject({ kind: 'blocked' });
  expect(
    await task(groups(), {
      ...request,
      allowApply: true,
      input: {},
      known: {},
      name: 'update',
      otherGroups: {},
      preview: true,
      schedule: null,
      settings: {},
    }),
  ).toMatchObject({ kind: 'blocked', reason: expect.stringContaining('source') });
  host.refresh = async () => true;
  expect(await apply(corrected)).toMatchObject({ results: [{ outcome: 'verified' }] });
  host.refresh = async () => false;
  const rotation = { ...corrected, keys: rotated.keys };
  expect(await apply(rotation)).toMatchObject({ results: [{ outcome: 'failed' }] });
  expect(await preview(rotation)).toMatchObject([
    { before: { active: { fingerprints: [newKey] }, verified: { fingerprints: [oldKey] } } },
  ]);
  expect(await change(groups(), request)).toMatchObject({
    kind: 'blocked',
    reason: expect.stringContaining('replace'),
  });
  const original = readFileSync(file, 'utf8');
  expect(
    await change(
      {},
      {
        ...request,
        handBack: true,
        managed: {
          'source/tools': { repository: 'saved' },
          'tool:arm64': { adopted: true, sources: ['base'], version: '1.0' },
        },
      },
    ),
  ).toMatchObject({ kind: 'planned', steps: [{ action: 'hand-back', key: 'tool:arm64' }] });
  expect(readFileSync(file, 'utf8')).toBe(original);
});
test('drift, ambiguous declarations and a source already read through another file stop review', async () => {
  const { host, change, file } = fixture();
  const duplicate = { ...tools, name: 'other' };
  await Promise.all(
    [duplicate, rotated].map(async (other) => {
      expect(
        await change({ base: { packages: [], sources: [tools, other] } }, request),
      ).toMatchObject({ kind: 'blocked' });
    }),
  );
  host.configured = async () =>
    'https://example.com/tools/dists/stable/\t/etc/apt/sources.list.d/vendor.list:1';
  expect(await change(groups(), request)).toMatchObject({ kind: 'blocked' });
  host.configured = async () => '';
  writeFileSync(file, 'other');
  expect(await change(groups(), request)).toMatchObject({ kind: 'blocked' });
  expect(readFileSync(file, 'utf8')).toBe('other');
});

test('a lost source step requires its completed refresh, even if the workspace changed', async () => {
  const { change, preview, host, file } = fixture();
  const lost = await preview();
  host.refresh = async () => {
    throw new Error('interrupted');
  };
  expect(await change(groups(), { ...request, reviewed: lost })).toMatchObject({
    results: [{ outcome: 'uncertain' }],
  });
  expect(await change(groups(), { ...request, lost })).toMatchObject({
    confirmed: [],
    kind: 'planned',
    steps: [{ before: { pending: expect.any(String) } }],
  });
  host.refresh = async () => true;
  const retry = await preview();
  await change(groups(), { ...request, reviewed: retry });
  const reply = await change(groups(rotated), { ...request, lost: retry });
  expect(reply).toMatchObject({
    confirmed: [{ key: 'source/tools', state: { repository: expect.any(String) } }],
    steps: [{ action: 'source', proposed: { added: [newKey] } }],
  });
  expect(await preview()).toMatchObject([{ action: 'source' }]);
  writeFileSync(file, 'other');
  expect(await change(groups(), { ...request, lost: retry })).toMatchObject({
    confirmed: [],
    kind: 'blocked',
  });
});

test('a transport change cannot give the same apt repository a second signing policy', async () => {
  const { host, change, root } = fixture();
  const reviewed = await change(groups(), request);
  if (reviewed.kind !== 'planned') {
    throw new Error('expected a source plan');
  }
  host.configured = async () =>
    'http://example.com/tools/dists/stable/\t/etc/apt/sources.list.d/vendor.list:1';
  expect(await change(groups(), request)).toMatchObject({
    kind: 'blocked',
    reason: expect.stringContaining('already uses'),
  });
  expect(await change(groups(), { ...request, reviewed: reviewed.steps })).toMatchObject({
    kind: 'blocked',
  });
  expect(readdirSync(root)).toEqual(['parts']);
  expect(readdirSync(host.parts)).toEqual([]);
  expect(await change(groups({ ...tools, suite: 'testing' }), request)).toMatchObject({
    kind: 'planned',
  });
  expect(
    await change(groups({ ...tools, uri: 'https://example.com:8443/tools' }), request),
  ).toMatchObject({ kind: 'planned' });
});

test('an unrelated flat archive with its own Release directory permits source, package and update plans', async () => {
  const { host, change, preview, task } = fixture();
  host.configured = async () => 'https://example.org/flat/\t/etc/apt/sources.list.d/flat.list:1';
  const reviewed = await preview();
  const applied = await change(groups(), { ...request, reviewed });
  if (applied.kind !== 'applied' || applied.results[0]?.outcome !== 'verified') {
    throw new Error('source did not verify');
  }
  const managed = { 'source/tools': applied.results[0].state };
  expect(await change(groups(), { ...request, managed })).toMatchObject({
    kind: 'planned',
    steps: [{ action: 'adopt' }],
  });
  expect(
    await task(groups(), {
      allowApply: true,
      input: {},
      known: {},
      managed,
      name: 'update',
      otherGroups: {},
      preview: true,
      schedule: null,
      settings: {},
    }),
  ).toMatchObject({ items: [], kind: 'items' });
  host.configured = async () => 'https://example.org/flat/';
  expect(await change(groups(), { ...request, managed })).toMatchObject({ kind: 'blocked' });
});

test('missing gpg blocks the source with a key-reader diagnosis and no write', async () => {
  const { change, host, root } = fixture();
  Object.assign(host, { fingerprints: repositories.fingerprints });
  const spawn = vi.spyOn(Bun, 'spawn').mockImplementation(() => {
    throw new Error('Executable not found in $PATH: "gpg"');
  });
  try {
    expect(await change(groups(), request)).toMatchObject({
      kind: 'blocked',
      reason: expect.stringContaining('Check gpg'),
    });
    expect(readdirSync(root)).toEqual(['parts']);
    expect(readdirSync(host.parts)).toEqual([]);
  } finally {
    spawn.mockRestore();
  }
});

test.each(['https', 'tor+https'])(
  'a flat %s entry with the same Release directory blocks review before writing',
  async (transport) => {
    const { host, change, root } = fixture();
    host.configured = async () =>
      `${transport}://example.com/tools/dists/stable/\t/etc/apt/sources.list.d/vendor.list:1`;
    expect(await change(groups(), request)).toMatchObject({
      kind: 'blocked',
      reason: expect.stringContaining('already uses'),
    });
    expect(readdirSync(root)).toEqual(['parts']);
    expect(readdirSync(host.parts)).toEqual([]);
  },
);
