import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test, vi } from 'vite-plus/test';

import { readPolicies } from '../../../examples/inventory/recipes/apt-native.js';
import { repositories } from '../../../examples/inventory/recipes/apt-repository.js';
import type { SourceHost } from '../../../examples/inventory/recipes/apt-sources.js';
import { both, demo, listed, ok, ran, record, setup, step } from './apt.fixture.js';
import type { World } from './apt.fixture.js';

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

const archive = '500 https://example.org/debian trixie/main arm64 Packages';
const signed = '500 https://example.com/tools stable/main arm64 Packages';
/** A package in `apt-cache policy`, in the form that apt 3.0.4 and 3.2.2 print. */
const policy = (
  candidate: string,
  versions: [version: string, priority: number, ...origins: string[]][],
  name = 'tool',
) =>
  [
    `${name}:`,
    '  Installed: (none)',
    `  Candidate: ${candidate}`,
    '  Version table:',
    ...versions.flatMap(([version, priority, ...origins]) => [
      `     ${version} ${priority}`,
      ...origins.map((origin) => `        ${origin}`),
    ]),
  ].join('\n');
/** What apt reports for one set of sources: as installed now, and from its package lists alone. */
type Report = { installed: string; listed: string };
const offer = (version: string, origin: string, ...names: string[]): Report => {
  const text = (names.length ? names : ['tool'])
    .map((name) => policy(version, [[version, 500, origin]], name))
    .join('\n');
  return { installed: text, listed: text };
};
const alone = 'handspike-tools.sources';

function fixture(world: Partial<World> = {}) {
  const root = makeScratchDirectory('sources');
  const parts = join(root, 'parts');
  mkdirSync(parts);
  const file = join(parts, 'handspike-tools.sources');
  /** The reports by the names of the source files in the set. Null is one that cannot be read. */
  const reports: Record<string, Report | null> = {};
  /** The sets of sources that the recipe read. */
  const views: string[] = [];
  const host: SourceHost = {
    architectures: async () => ['arm64'],
    configured: async () => '',
    fingerprints: async (block: string) => (block === tools.keys ? [oldKey] : [newKey]),
    lists: async () => 'complete',
    owner: statSync(parts).uid,
    parts,
    paths: async () => ({ main: join(root, 'sources.list'), parts }),
    records: join(root, 'records'),
    refresh: async () => true,
    untrusted: async () => [],
    view: async (partsInView, wanted, native, options) => {
      const main = options?.main;
      const files = main ? [main, ...partsInView] : partsInView;
      if (!wanted.length) {
        return new Map();
      }
      const set = files.map((path) => basename(path)).join(' ');
      views.push(set);
      const report = reports[set] === undefined ? { installed: '', listed: '' } : reports[set];
      return report ? readPolicies(report.installed, report.listed, native) : undefined;
    },
  };
  const { apt, broken, change, calls, files, task } = setup(
    { packages: [['tool', 'arm64', ok, '1.0']], ...world },
    host,
  );
  const preview = async (source = tools, managed = {}) => {
    const result = await change(groups(source), { ...request, managed });
    if (result.kind !== 'planned') {
      throw new Error(JSON.stringify(result));
    }
    return result.steps;
  };
  /** Review and refresh these sources, and answer with what the Hub then records. */
  const verify = async (...declared: (typeof tools)[]) => {
    const managed: Record<string, { repository: string }> = {};
    const input = { base: { packages: [], sources: declared } };
    for (const { name } of declared) {
      // eslint-disable-next-line no-await-in-loop
      const planned = await change(input, { ...request, managed });
      const reviewed = 'steps' in planned ? planned.steps! : [];
      // eslint-disable-next-line no-await-in-loop
      const reply = await change(input, { ...request, managed, reviewed });
      if (reply.kind !== 'applied' || reply.results[0]?.outcome !== 'verified') {
        throw new Error(JSON.stringify(reply));
      }
      managed[`source/${name}`] = reply.results[0].state as { repository: string };
    }
    calls.length = 0;
    return managed;
  };
  /** Plan for these selected packages, without a declaration of any source. */
  const drop = async (packages: string[], managed = {}, extra = {}) =>
    change({ base: { packages } }, { ...request, managed, ...extra });
  return {
    apt,
    broken,
    calls,
    change,
    drop,
    file,
    files,
    host,
    preview,
    reports,
    root,
    task,
    verify,
    views,
  };
}

test('a moved source directory stops the first addition before any source or record is written', async () => {
  const { host, change, preview } = fixture();
  const reviewed = await preview();
  host.paths = async () => ({ main: '/etc/apt/sources.list', parts: '/srv/other' });
  const stopped = { kind: 'blocked', reason: expect.stringContaining('Dir::Etc::sourceparts') };
  expect(await change(groups(), request)).toMatchObject(stopped);
  expect(await change(groups(), { ...request, reviewed })).toMatchObject(stopped);
  expect(readdirSync(host.parts)).toEqual([]);
  expect(existsSync(host.records)).toBe(false);
});

test('a linked parent keeps the default source directory name reported by apt', async () => {
  const { root, host, change } = fixture();
  const parent = join(root, 'apt-link');
  symlinkSync(root, parent);
  host.parts = join(parent, basename(host.parts));
  host.paths = async () => ({ main: '', parts: host.parts });
  expect(await change(groups(), request)).toMatchObject({
    kind: 'planned',
    steps: [{ action: 'source' }],
  });
});

test.each(['owner', 'mode', 'missing'])(
  'diagnose the source directory itself: %s',
  async (problem) => {
    const { host, change, root } = fixture();
    if (problem === 'mode') {
      chmodSync(host.parts, 0o775);
    } else if (problem === 'owner') {
      host.owner += 1;
    } else {
      host.parts = join(root, 'absent');
    }
    host.paths = async () => ({ main: '', parts: host.parts });
    expect(await change(groups(), request)).toMatchObject({
      kind: 'blocked',
      reason: expect.stringContaining(
        problem === 'missing' ? 'Cannot inspect apt source files' : 'Check ownership',
      ),
    });
  },
);

test('the default source directory itself cannot be a symlink', async () => {
  const { root, host, change } = fixture();
  const alias = join(root, 'alias');
  symlinkSync(host.parts, alias);
  host.parts = alias;
  host.paths = async () => ({ main: '', parts: alias });
  expect(await change(groups(), request)).toMatchObject({
    kind: 'blocked',
    reason: expect.stringContaining('Dir::Etc::sourceparts'),
  });
});

test('the last check before adding a source reports an unreadable configuration', async () => {
  const { host, change, preview } = fixture();
  const reviewed = await preview();
  const { paths } = host;
  host.paths = vi
    .fn(paths)
    .mockResolvedValueOnce(await paths())
    .mockResolvedValue(undefined);
  expect(await change(groups(), { ...request, reviewed })).toMatchObject({
    kind: 'blocked',
    reason: expect.stringContaining('Cannot verify apt source paths'),
  });
  expect(existsSync(host.records)).toBe(false);
  expect(readdirSync(host.parts)).toEqual([]);
});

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
  expect(await change({}, request)).toMatchObject({
    kind: 'planned',
    steps: [{ action: 'retire', before: { verified: null } }],
  });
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

const spare = { ...tools, name: 'spare', uri: 'https://example.com/spare' };
const pinned = (priority: number) =>
  `${priority} https://example.org/debian trixie/main arm64 Packages`;

test('a dropped source is retired alone, and the review shows where apt takes its packages from then', async () => {
  const { drop, reports, verify, views } = fixture();
  const managed = { ...(await verify(tools)), 'tool:arm64': record };
  reports['sources.list'] = offer('2.0', archive);
  reports[alone] = offer('1.0', signed);
  expect(await drop(['tool'], managed)).toStrictEqual({
    exact: true,
    kind: 'planned',
    steps: [
      {
        action: 'retire',
        before: {
          active: expect.objectContaining({ fingerprints: [oldKey], uri: tools.uri }),
          lists: 'complete',
          packages: {
            'tool:arm64': {
              origins: ['https://example.org/debian trixie/main arm64 Packages'],
              version: '1.0',
            },
          },
          pending: null,
          verified: expect.objectContaining({ fingerprints: [oldKey] }),
        },
        key: 'source/tools',
        privileged: true,
        proposed: null,
        reason: 'No group declares this source, and no package needs it.',
      },
    ],
  });
  expect(views).toEqual(['sources.list', alone]);
});

test('a declared source that only the Hub still records is reviewed and written again', async () => {
  const { file, host, preview, verify } = fixture();
  const managed = await verify(tools);
  rmSync(file);
  rmSync(join(host.records, 'tools.json'));
  expect(await preview(tools, managed)).toMatchObject([
    { action: 'source', before: { active: null, pending: null, verified: null } },
  ]);
});

test('a declared source with a review or a refresh to do comes before every dropped source', async () => {
  const { change, host, verify, views } = fixture();
  const managed = await verify(tools);
  const planned = await change(groups(spare), { ...request, managed });
  expect(planned).toMatchObject({ steps: [{ action: 'source', key: 'source/spare' }] });
  host.refresh = async () => false;
  const reviewed = 'steps' in planned ? planned.steps! : [];
  await change(groups(spare), { ...request, managed, reviewed });
  // Its lists never count as supply while its refresh is unfinished, because nothing is judged yet.
  expect(await change(groups(spare), { ...request, managed })).toMatchObject({
    steps: [{ action: 'source', before: { pending: expect.any(String) }, key: 'source/spare' }],
  });
  expect(views).toEqual([]);
});

/** Two dropped sources beside each other, with a vendor file that this recipe does not manage. */
async function pair(world: Partial<World> = {}) {
  const node = fixture(world);
  const managed = await node.verify(spare, tools);
  writeFileSync(join(node.host.parts, 'vendor.list'), '');
  return { ...node, managed };
}
const rest = 'sources.list vendor.list';
const beside = 'handspike-spare.sources';
const held = 'hold ok installed';

test('a selected package that only a dropped source supplies stops the plan, before any other source goes', async () => {
  const { drop, managed, reports } = await pair();
  reports[alone] = offer('1.0', signed);
  expect(await drop(['tool'], { ...managed, 'tool:arm64': record })).toStrictEqual({
    exact: true,
    kind: 'blocked',
    reason:
      'No other source supplies tool:arm64, so the dropped source tools must stay. To go on, restore its declaration, declare a replacement, drop the packages from every group or hand managed packages back.',
    steps: [
      {
        action: null,
        before: { architecture: 'arm64', held: false, status: 'installed', version: '1.0' },
        key: 'tool:arm64',
        reason: 'It needs the dropped source tools. Selected by base.',
      },
    ],
  });
});

test.each([
  ['a managed package on hold', held, [], { 'tool:arm64': record }, 'On hold in dpkg.'],
  ['a selected package that is not managed yet', ok, ['tool'], {}, 'Selected by base.'],
  [
    'a selected package with unfinished work',
    'install ok half-configured',
    ['tool'],
    {},
    'Selected by base.',
  ],
])('%s keeps its source and stops the plan', async (_case, status, selected, packages, why) => {
  const { drop, reports, verify } = fixture({ packages: [['tool', 'arm64', status, '1.0']] });
  const managed = await verify(tools);
  reports[alone] = offer('1.0', signed);
  const reply = await drop(selected, { ...managed, ...packages });
  expect(reply).toMatchObject({
    kind: 'blocked',
    steps: [{ action: null, key: 'tool:arm64', reason: expect.stringContaining(why) }],
  });
});

test.each([
  ['is not installed', [], ['tool'], {}],
  ['left only its configuration', [['tool', 'arm64', 'deinstall ok config-files', '1.0']], [], {}],
  ['is neither managed nor selected', [['tool', 'arm64', ok, '1.0']], [], {}],
] as [string, World['packages'], string[], object][])(
  'a package that %s does not keep a source',
  async (_case, packages, selected) => {
    const { drop, reports, verify } = fixture({ packages: [['other', 'arm64', ok], ...packages] });
    const managed = await verify(tools);
    reports[alone] = offer('1.0', signed);
    expect(await drop(selected, managed)).toMatchObject({
      kind: 'planned',
      steps: [{ action: 'retire', before: { packages: {} } }],
    });
  },
);

test('of two sources that nothing needs, each plan takes one: first the one without a record on the Hub', async () => {
  const { drop, managed } = await pair();
  expect(await drop([], managed)).toMatchObject({ steps: [{ key: 'source/spare' }] });
  expect(await drop([], { 'source/spare': managed['source/spare'] })).toMatchObject({
    steps: [{ key: 'source/tools' }],
  });
});

test('a source that nothing needs is retired before the packages of another one go', async () => {
  const { drop, managed, reports, views } = await pair();
  reports[beside] = offer('1.0', signed);
  expect(await drop([], { ...managed, 'tool:arm64': record })).toMatchObject({
    steps: [{ action: 'retire', key: 'source/tools' }],
  });
  expect(views).toEqual([rest, beside, alone]);
});

test('a dropped source never counts as supply for the packages of another one', async () => {
  const { drop, managed, reports } = await pair();
  reports[beside] = offer('1.0', signed);
  reports[alone] = offer('1.0', signed);
  const reply = await drop(['tool'], managed);
  expect(reply).toMatchObject({
    kind: 'blocked',
    reason: expect.stringContaining('so the dropped source spare and 1 more must stay.'),
  });
  expect(step(reply as never, 'tool:arm64')?.reason).toBe(
    'It needs the dropped source spare. It needs the dropped source tools. Selected by base.',
  );
});

const at = (candidate: string, priority: number, line = priority): Report => {
  const text = policy(candidate, [[candidate, priority, pinned(line)]]);
  return { installed: text, listed: policy('(none)', [[candidate, priority, pinned(line)]]) };
};
test.each([
  ['the installed version at 100', at('1.0', 100), true],
  ['a newer version', at('2.0', 500), true],
  ['a version that only a pin for the package raises', at('1.0', 500, -1), true],
  ['a version at 99', at('1.0', 99), false],
  ['a version that a pin for the package forbids', at('1.0', -1, 500), false],
  ['no version', { installed: '', listed: '' }, false],
  [
    'only what dpkg itself records',
    {
      installed: policy('1.0', [['1.0', 100, '100 /var/lib/dpkg/status']]),
      listed: '',
    },
    false,
  ],
  [
    'a candidate of none',
    {
      installed: policy('(none)', [['1.0', -1, archive]]),
      listed: policy('(none)', [['1.0', -1, archive]]),
    },
    false,
  ],
  [
    'a version that apt lists twice, with the higher priority last',
    {
      installed: policy('1.0', [['1.0', 500, archive]]),
      listed: policy('1.0', [
        ['1.0', 1, pinned(1)],
        ['1.0', 500, archive],
      ]),
    },
    true,
  ],
])('the other sources stand in for a dropped one with %s: %s', async (_case, report, supplies) => {
  const { drop, reports, verify } = fixture();
  const managed = { ...(await verify(tools)), 'tool:arm64': record };
  reports['sources.list'] = report;
  reports[alone] = offer('1.0', signed);
  expect(await drop(['tool'], managed)).toMatchObject(
    supplies
      ? {
          steps: [
            {
              action: 'retire',
              before: {
                packages: { 'tool:arm64': { origins: [expect.stringContaining('example.org')] } },
              },
            },
          ],
        }
      : { kind: 'blocked', steps: [{ action: null, key: 'tool:arm64' }] },
  );
});

const two = { packages: [['tool', 'arm64', ok, '2.0']] } satisfies Partial<World>;
test('a pin that makes the other sources downgrade a package keeps its source', async () => {
  const { drop, reports, verify } = fixture(two);
  const managed = await verify(tools);
  const offers: [string, number, string][] = [
    ['2.0', 500, archive],
    ['1.0', 1001, pinned(1001)],
  ];
  reports['sources.list'] = { installed: policy('1.0', offers), listed: policy('1.0', offers) };
  reports[alone] = offer('2.0', signed);
  expect(await drop(['tool'], managed)).toMatchObject({ kind: 'blocked' });
});

test('a pin that prefers an older version does not hide what a dropped source offers', async () => {
  const { drop, reports, verify } = fixture(two);
  const managed = await verify(tools);
  const offers: [string, number, string][] = [
    ['2.0', 500, signed],
    ['1.0', 1001, signed],
  ];
  reports[alone] = { installed: policy('1.0', offers), listed: policy('1.0', offers) };
  expect(await drop(['tool'], managed)).toMatchObject({ kind: 'blocked' });
});

test.each([
  ['99', policy('1.0', [['1.0', 99, signed]])],
  ['an older version', policy('1.0', [['1.0', 500, signed]])],
])('a dropped source that offers only %s is not needed', async (_case, text) => {
  const { drop, reports, verify } = fixture(two);
  const managed = await verify(tools);
  reports[alone] = { installed: text, listed: text };
  expect(await drop(['tool'], managed)).toMatchObject({
    steps: [{ action: 'retire', before: { packages: {} } }],
  });
});

test('a report that cannot be read stops the plan without a word about a package', async () => {
  const unreadable = policy('1.0', [['1.0', 500, signed]]).replace('1.0 500', '1.0 high');
  for (const spoil of [
    ({ broken }: ReturnType<typeof fixture>) => broken.add('dpkg-query'),
    ({ broken }: ReturnType<typeof fixture>) => broken.add('--compare-versions'),
    ({ host }: ReturnType<typeof fixture>) =>
      Object.assign(host, { untrusted: async () => undefined }),
    ({ host }: ReturnType<typeof fixture>) => Object.assign(host, { lists: async () => undefined }),
    ({ reports }: ReturnType<typeof fixture>) => Object.assign(reports, { 'sources.list': null }),
    ({ reports }: ReturnType<typeof fixture>) => Object.assign(reports, { [alone]: null }),
    ({ reports }: ReturnType<typeof fixture>) =>
      Object.assign(reports, { [alone]: { installed: unreadable, listed: unreadable } }),
  ]) {
    const node = fixture();
    // eslint-disable-next-line no-await-in-loop
    const managed = await node.verify(tools);
    node.reports['sources.list'] = offer('2.0', archive);
    node.reports[alone] = offer('1.0', signed);
    spoil(node);
    // eslint-disable-next-line no-await-in-loop
    const reply = await node.drop(['tool'], managed);
    expect(reply).toMatchObject({
      kind: 'blocked',
      reason: expect.stringMatching(/^(?:dpkg cannot compare|Cannot read)/u),
    });
    expect(reply).not.toHaveProperty('steps');
    expect(JSON.stringify(reply)).not.toContain('tool:');
  }
});

test('files with a list that apt does not trust count neither as supply nor as need', async () => {
  const { drop, host, managed, root, views } = await pair();
  host.untrusted = async () => [join(host.parts, 'vendor.list'), join(root, 'sources.list')];
  await drop(['tool'], managed);
  expect(views[0]).toBe('');
  // A Node can name another main list, and then no file in the folder has the untrusted entry.
  host.paths = async () => ({ main: join(root, 'main.list'), parts: host.parts });
  host.untrusted = async () => [join(root, 'main.list'), join(host.parts, alone)];
  views.length = 0;
  await drop(['tool'], managed);
  expect(views).toEqual(['vendor.list', beside]);
});

test('an untrusted main list in the parts directory cannot also supply a package as the main list', async () => {
  const { drop, host, managed, views } = await pair();
  const main = join(host.parts, 'vendor.list');
  host.paths = async () => ({ main, parts: host.parts });
  host.untrusted = async () => [main];
  await drop(['tool'], managed);
  expect(views[0]).toBe('');
});

test('incomplete lists of a verified source stop the plan only while a package has no other supply', async () => {
  const { drop, host, reports, verify } = fixture();
  const managed = { ...(await verify(tools)), 'tool:arm64': record };
  host.lists = async () => 'incomplete';
  const reply = await drop([], managed);
  expect(reply).toMatchObject({
    kind: 'blocked',
    reason: expect.stringMatching(
      /^No other source supplies tool:arm64, .* source tools must stay\. Package lists of a dropped source are missing or untrusted\. To go on, run "apt-get update"/u,
    ),
    steps: [{ action: null, key: 'tool:arm64', reason: expect.stringContaining('are missing') }],
  });
  reports['sources.list'] = offer('1.0', archive);
  expect(await drop([], managed)).toMatchObject({
    steps: [{ action: 'retire', before: { lists: 'incomplete', packages: {} } }],
  });
});

test.each([
  ['an unselected package on hold', held, [], 'complete', true],
  ['a selected package on hold', held, ['tool'], 'complete', false],
  ['an unselected package on hold, without the lists', held, [], 'incomplete', false],
  ['a selected package on hold, without the lists', held, ['tool'], 'incomplete', false],
] as const)(
  'a stop for %s offers to release the hold only when that lets the plan go on',
  async (_case, status, selected, lists, offers) => {
    const { drop, host, reports, verify } = fixture({
      packages: [['tool', 'arm64', status, '1.0']],
    });
    const managed = { ...(await verify(tools)), 'tool:arm64': record };
    host.lists = async () => lists;
    reports[alone] = offer('1.0', signed);
    const reply = await drop([...selected], managed);
    expect(reply).toMatchObject({ kind: 'blocked', steps: [{ key: 'tool:arm64' }] });
    expect('reason' in reply && reply.reason!.includes('apt-mark unhold')).toBe(offers);
  },
);

test('incomplete lists of a source that never verified do not stop its retirement', async () => {
  const { change, drop, host, preview } = fixture();
  host.refresh = async () => false;
  await change(groups(), { ...request, reviewed: await preview() });
  host.lists = async () => 'incomplete';
  expect(await drop(['tool'])).toMatchObject({
    steps: [
      {
        action: 'retire',
        before: { lists: 'incomplete', pending: expect.any(String), verified: null },
      },
    ],
  });
});

test('the reason of a stopped plan fits for the longest names', async () => {
  const name = `a${'b'.repeat(127)}`;
  const long = ['c', 'd', 'e', 'f'].map((start) => start.repeat(200));
  for (const packages of [long, long.map((key) => key.slice(0, 100)), ['tool']]) {
    for (const lists of ['complete', 'incomplete'] as const) {
      const node = fixture({ packages: packages.map((key) => [key, 'arm64', held, '1.0']) });
      // eslint-disable-next-line no-await-in-loop
      const managed = await node.verify(
        { ...tools, name },
        { ...spare, name: `${name.slice(1)}c` },
      );
      node.host.lists = async () => lists;
      for (const source of [name, `${name.slice(1)}c`]) {
        node.reports[`handspike-${source}.sources`] = offer('1.0', signed, ...packages);
      }
      // eslint-disable-next-line no-await-in-loop
      const reply = await node.drop(packages, managed);
      const { reason, steps } = reply as { reason: string; steps: unknown[] };
      expect(reason.length).toBeLessThanOrEqual(512);
      expect(reason).toContain(name);
      expect(reason).toMatch(/hand managed packages back\.$/u);
      expect(reason).toMatch(/supplies (?:4 of the packages|c+:arm64 and 3 more|tool:arm64),/u);
      expect(steps).toHaveLength(packages.length);
    }
  }
});

test('the record of a source that is gone from the Node is released alone, without any report', async () => {
  const { calls, drop, file, host, managed, views } = await pair();
  expect(
    await drop(['tool'], { 'source/other': managed['source/tools'], ...managed }),
  ).toMatchObject({
    steps: [{ action: 'release', key: 'source/other' }],
  });
  for (const name of ['spare', 'tools']) {
    rmSync(join(host.parts, `handspike-${name}.sources`));
    rmSync(join(host.records, `${name}.json`));
  }
  calls.length = 0;
  views.length = 0;
  expect(await drop(['tool'], managed)).toStrictEqual({
    exact: true,
    kind: 'planned',
    steps: [
      {
        action: 'release',
        before: { active: null, pending: null, verified: null },
        key: 'source/spare',
        reason: 'No group declares this source. Its file and its record are gone from the Node.',
      },
    ],
  });
  expect(calls).toEqual([]);
  expect(views).toEqual([]);
  writeFileSync(file, 'other');
  expect(await drop([], { 'source/tools': managed['source/tools'] })).toMatchObject({
    kind: 'blocked',
  });
  rmSync(file);
  chmodSync(host.records, 0o777);
  expect(await drop([], managed)).toMatchObject({ kind: 'blocked' });
});

const gone = (...names: string[]) =>
  demo(
    names.map((name) => `Remv ${name} [1.0]`).join('\n'),
    `0 upgraded, 0 newly installed, ${names.length} to remove`,
  );

test('while only packages that lost their selection need a source, the plan only uninstalls', async () => {
  const { calls, drop, files, reports, verify, views } = fixture({
    candidates: { 'kept:arm64': { version: '2.0' }, 'new:arm64': { version: '2.0' } },
    packages: [
      ['kept', 'arm64', ok, '1.0'],
      ['new', 'arm64', ok, '1.0'],
      ['tool', 'arm64', ok, '1.0'],
    ],
    simulations: { 'install tool:arm64-': gone('tool') },
  });
  const managed = {
    ...(await verify(tools)),
    'absent:arm64': record,
    'kept:arm64': record,
    'tool:arm64': record,
  };
  reports['sources.list'] = offer('2.0', archive, 'kept', 'new');
  reports[alone] = offer('1.0', signed);
  // Neither a missing index nor an unknown package stops a plan that installs nothing.
  files.delete('/lists/main');
  const waits = 'Any change to it waits for the retirement of the source tools.';
  expect(await drop(['kept', 'missing', 'new'], managed)).toMatchObject({
    kind: 'planned',
    steps: [
      { action: null, key: 'kept:arm64', reason: `Selected by base. ${waits}` },
      { action: null, key: 'missing:arm64', reason: `Selected by base. ${waits}` },
      {
        action: 'adopt',
        key: 'new:arm64',
        reason: 'Selected by base. This brings it under management.',
      },
      { action: 'release', key: 'absent:arm64' },
      { action: 'uninstall', key: 'tool:arm64', privileged: true, proposed: null },
    ],
  });
  expect(views).toEqual(['sources.list', alone]);
  expect(calls.filter((args) => args.includes('policy') || args.includes('indextargets'))).toEqual(
    [],
  );
});

test.each([
  [
    'installs a package',
    `0 upgraded, 1 newly installed, 1 to remove and 60 not upgraded.
Remv tool [1.0]
Inst other (1.0 Lab:lab [arm64])`,
    'install other:arm64',
  ],
  [
    'upgrades a selected package',
    `1 upgraded, 0 newly installed, 1 to remove and 60 not upgraded.
Remv tool [1.0]
Inst kept [1.0] (2.0 Lab:lab [arm64])`,
    'upgrade kept:arm64',
  ],
  ['removes another package', gone('tool', 'kept'), 'remove kept:arm64, which a group selects'],
])('an uninstall for a dropped source that also %s stops the plan', async (_case, report, what) => {
  const { drop, reports, verify } = fixture({
    packages: [
      ['kept', 'arm64', ok, '1.0'],
      ['tool', 'arm64', ok, '1.0'],
    ],
    simulations: { 'install tool:arm64-': report },
  });
  const managed = { ...(await verify(tools)), 'kept:arm64': record, 'tool:arm64': record };
  reports['sources.list'] = offer('1.0', archive, 'kept');
  reports[alone] = offer('1.0', signed);
  expect(await drop(['kept'], managed)).toMatchObject({
    kind: 'blocked',
    reason: `Apt would ${what}. This plan may only uninstall, because the source tools waits to be retired. Hand back the package whose uninstall causes it.`,
    steps: expect.arrayContaining([expect.objectContaining({ action: 'uninstall' })]),
  });
});

test('the reason of a stopped uninstall names the handback for the longest names', async () => {
  const long = ['c', 'd', 'e', 'f'].map((start) => start.repeat(200));
  const { drop, reports, verify } = fixture({
    packages: [
      ['tool', 'arm64', ok, '1.0'],
      ...long.map((key) => [key, 'arm64', ok, '1.0'] as const),
    ].map(([name, arch, status, version]) => [name, arch, status, version]),
    simulations: { 'install tool:arm64-': gone('tool', ...long) },
  });
  const name = `a${'b'.repeat(127)}`;
  const managed = { ...(await verify({ ...tools, name })), 'tool:arm64': record };
  reports[`handspike-${name}.sources`] = offer('1.0', signed);
  const reply = (await drop([], managed)) as { kind: string; reason: string };
  expect(reply.kind).toBe('blocked');
  expect(reply.reason.length).toBeLessThanOrEqual(512);
  expect(reply.reason).toMatch(/^Apt would .*Hand back the package whose uninstall causes it\.$/u);
});

test('unfinished work of dpkg still stops a plan that only uninstalls', async () => {
  const { drop, reports, verify } = fixture({
    packages: [['tool', 'arm64', 'install ok half-configured', '1.0']],
  });
  const managed = { ...(await verify(tools)), 'tool:arm64': record };
  reports[alone] = offer('1.0', signed);
  expect(await drop([], managed)).toMatchObject({
    kind: 'blocked',
    reason: expect.stringContaining('unfinished work'),
  });
});

test('the reason for unfinished work of dpkg names the repair for the longest names', async () => {
  const half = 'install ok half-configured';
  for (const [length, named] of [
    [200, /: c+:arm64 \(half-configured\) and 2 more\./u],
    [500, /: 3 of the packages\./u],
  ] as const) {
    const { drop, reports, verify } = fixture({
      packages: [
        ['tool', 'arm64', ok, '1.0'],
        ...['c', 'd', 'e'].map((start): [string, string, string, string] => [
          start.repeat(length),
          'arm64',
          half,
          '1.0',
        ]),
      ],
    });
    // eslint-disable-next-line no-await-in-loop
    const managed = { ...(await verify(tools)), 'tool:arm64': record };
    reports[alone] = offer('1.0', signed);
    // eslint-disable-next-line no-await-in-loop
    const reply = (await drop([], managed)) as { kind: string; reason: string };
    expect(reply.kind).toBe('blocked');
    expect(reply.reason.length).toBeLessThanOrEqual(512);
    expect(reply.reason).toMatch(named);
    expect(reply.reason).toMatch(/^dpkg has unfinished work: .* Repair it first\.$/u);
  }
});

test('an unfinished refresh of a dropped source does not hold back the uninstall of its packages', async () => {
  const { change, drop, host, preview, reports } = fixture({
    simulations: { 'install tool:arm64-': gone('tool') },
  });
  host.refresh = async () => false;
  await change(groups(), { ...request, reviewed: await preview() });
  reports[alone] = offer('1.0', signed);
  expect(await drop([], { 'tool:arm64': record })).toMatchObject({
    steps: [{ action: 'uninstall', key: 'tool:arm64' }],
  });
});

/** A verified source that nothing needs, and the reviewed step that retires it. */
async function retirable(...others: (typeof tools)[]) {
  const node = fixture({ simulations: { 'install tool:arm64-': gone('tool') } });
  const managed = await node.verify(tools, ...others);
  const retire = async (extra = {}) => node.drop([], managed, extra);
  const planned = async () => {
    const reply = await retire();
    if (reply.kind !== 'planned') {
      throw new Error(JSON.stringify(reply));
    }
    return reply.steps;
  };
  const saved = join(node.host.records, 'tools.json');
  return { ...node, managed, planned, retire, saved };
}
const nowhere = { active: null, pending: null, verified: null };

async function reviewedWithHardLink() {
  const { drop, file, host, managed, reports, root, saved } = await retirable();
  const copy = join(host.parts, 'copy.sources');
  reports[alone] = offer('1.0', signed);
  reports['sources.list copy.sources'] = offer('1.0', signed);
  linkSync(file, copy);
  const due = await drop(['tool'], managed);
  const reviewed = 'steps' in due ? due.steps : [];
  expect(reviewed).toMatchObject([{ action: 'retire' }]);
  const contents = () => [file, saved].map((path) => readFileSync(path, 'utf8'));
  const apply = () => drop(['tool'], managed, { reviewed });
  return { apply, contents, copy, drop, file, host, managed, root };
}

test('a fragment must still supply the package after the reviewed source file goes', async () => {
  const { apply, contents, copy, drop, host, managed, root } = await reviewedWithHardLink();
  const before = contents();
  rmSync(copy);
  symlinkSync(host.parts, join(root, 'alias'));
  symlinkSync(`alias/${alone}`, join(root, 'next'));
  symlinkSync('../next', copy);
  const stopped = { kind: 'blocked', reason: expect.stringContaining('No other source supplies') };
  expect(await drop(['tool'], managed)).toMatchObject(stopped);
  expect(await apply()).toMatchObject(stopped);
  expect(contents()).toEqual(before);
});

test('short relative links can reach a surviving hard link even when their combined text exceeds the path limit', async () => {
  const { apply, copy, file, root } = await reviewedWithHardLink();
  const segment = 'x'.repeat(180);
  mkdirSync(join(root, segment));
  linkSync(file, join(root, alone));
  for (let i = 0; i < 25; i += 1) {
    symlinkSync(`${segment}/../${i === 24 ? alone : i + 1}`, join(root, String(i)));
  }
  rmSync(copy);
  symlinkSync('../0', copy);
  expect(existsSync(copy)).toBe(true);
  expect(await apply()).toMatchObject({ kind: 'applied', results: [{ outcome: 'verified' }] });
  expect(existsSync(file)).toBe(false);
  expect(existsSync(copy)).toBe(true);
});

test.each(['direct', 'symbolic', 'hard'])(
  'a %s link from the main list cannot replace a dropped source',
  async (kind) => {
    const { drop, file, host, managed, planned, reports, retire, root, saved } = await retirable();
    const reviewed = await planned();
    const main = kind === 'direct' ? file : join(root, 'main.sources');
    if (kind === 'symbolic') {
      symlinkSync(file, main);
    } else if (kind === 'hard') {
      linkSync(file, main);
    }
    const before = [file, saved].map((path) => readFileSync(path, 'utf8'));
    reports[alone] = offer('1.0', signed);
    reports['sources.list'] = offer('1.0', signed);
    host.paths = async () => ({ main, parts: host.parts });
    const stopped = { kind: 'blocked', reason: expect.stringContaining('Dir::Etc::sourcelist') };
    expect(await drop(['tool'], managed)).toMatchObject(stopped);
    expect(await retire({ reviewed })).toMatchObject(stopped);
    expect([file, saved].map((path) => readFileSync(path, 'utf8'))).toEqual(before);
  },
);

test('an unrelated fragment that apt cannot follow does not block retirement', async () => {
  const { drop, host, managed, reports } = await retirable();
  symlinkSync('vendor.list', join(host.parts, 'vendor.list'));
  reports[alone] = offer('1.0', signed);
  reports['sources.list'] = offer('1.0', archive);
  const due = await drop(['tool'], managed);
  const reviewed = 'steps' in due ? due.steps : [];
  expect(reviewed).toMatchObject([{ action: 'retire' }]);
  expect(await drop(['tool'], managed, { reviewed })).toMatchObject({
    kind: 'applied',
    results: [{ outcome: 'verified' }],
  });
});

test('an unrelated dangling main list works like an absent main list', async () => {
  const { host, root, retire } = await retirable();
  const main = join(root, 'main.list');
  symlinkSync('absent.list', main);
  host.paths = async () => ({ main, parts: host.parts });
  expect(await retire()).toMatchObject({ kind: 'planned', steps: [{ action: 'retire' }] });
});

test('a main list linked through a directory alias to a missing dropped file still stops release', async () => {
  const { file, saved, host, root, retire } = await retirable();
  rmSync(file);
  rmSync(saved);
  const main = join(root, 'main.sources');
  symlinkSync(host.parts, join(root, 'alias'));
  symlinkSync('alias/handspike-tools.sources', join(root, 'next.sources'));
  symlinkSync('next.sources', main);
  host.paths = async () => ({ main, parts: host.parts });
  expect(await retire()).toMatchObject({
    kind: 'blocked',
    reason: expect.stringContaining('dropped source tools'),
  });
});

test.each(['/', '///'])(
  'a dangling main list ending in %s still blocks an interrupted retirement',
  async (suffix) => {
    const { file, saved, host, root, retire } = await retirable();
    const data = JSON.parse(readFileSync(saved, 'utf8'));
    writeFileSync(saved, JSON.stringify({ ...data, retiring: 'mark' }));
    rmSync(file);
    const main = join(root, 'main.sources');
    symlinkSync(file + suffix, main);
    host.paths = async () => ({ main, parts: host.parts });
    expect(await retire()).toMatchObject({
      kind: 'blocked',
      reason: expect.stringContaining('dropped source tools'),
    });
  },
);

test('a main list link loop leaves the source in place', async () => {
  const { host, root, retire } = await retirable();
  const main = join(root, 'main.list');
  symlinkSync('main.list', main);
  host.paths = async () => ({ main, parts: host.parts });
  expect(await retire()).toMatchObject({
    kind: 'blocked',
    reason: expect.stringContaining('Cannot verify'),
  });
});

test('a surviving fragment replaced by a symlink during the final supply check stops retirement', async () => {
  const { apply, contents, copy, file, host } = await reviewedWithHardLink();
  const before = contents();
  let reads = 0;
  host.lists = async () => {
    if (++reads === 2) {
      rmSync(copy);
      symlinkSync(file, copy);
    }
    return 'complete';
  };
  expect(await apply()).toMatchObject({ kind: 'stale' });
  expect(contents()).toEqual(before);
});

test('a changed main list during the final supply check stops retirement before marking it', async () => {
  const { file, saved, planned, retire, host } = await retirable();
  const reviewed = await planned();
  const before = [file, saved].map((path) => readFileSync(path, 'utf8'));
  let reads = 0;
  host.lists = async () => {
    if (++reads === 2) {
      host.paths = async () => ({ main: file, parts: host.parts });
    }
    return 'complete';
  };
  expect(await retire({ reviewed })).toMatchObject({
    kind: 'blocked',
    reason: expect.stringContaining('Dir::Etc::sourcelist'),
  });
  expect([file, saved].map((path) => readFileSync(path, 'utf8'))).toEqual(before);
});

test('a replacement main list must still be the one used in the retirement review', async () => {
  const { drop, file, host, managed, reports, root } = await retirable();
  reports[alone] = offer('1.0', signed);
  reports['sources.list'] = offer('1.0', archive);
  const planned = await drop(['tool'], managed);
  const reviewed = 'steps' in planned ? planned.steps : [];
  expect(reviewed).toMatchObject([{ action: 'retire' }]);
  let reads = 0;
  host.lists = async () => {
    if (++reads === 2) {
      host.paths = async () => ({ main: join(root, 'other.list'), parts: host.parts });
    }
    return 'complete';
  };
  expect(await drop(['tool'], managed, { reviewed })).toMatchObject({ kind: 'stale' });
  expect(existsSync(file)).toBe(true);
});

test('releasing a Hub-only source record still requires verifiable source paths', async () => {
  const { file, saved, host, retire } = await retirable();
  rmSync(file);
  rmSync(saved);
  host.paths = async () => undefined;
  expect(await retire()).toMatchObject({
    kind: 'blocked',
    reason: expect.stringContaining('apt source paths'),
  });
});

test('package-only work and handback do not require a source configuration report', async () => {
  const { drop, host, verify } = fixture();
  const { paths } = host;
  const missing = vi.fn(async () => undefined);
  host.paths = missing;
  expect(await drop([])).toMatchObject({ kind: 'planned' });
  host.paths = paths;
  const managed = { ...(await verify(tools)), 'tool:arm64': record };
  host.paths = missing;
  expect(await drop([], managed, { handBack: true })).toMatchObject({
    steps: [{ action: 'hand-back' }],
  });
  expect(missing).not.toHaveBeenCalled();
});

test('the release of a source changes only the record of the Hub, and leaves the other source for its own plan', async () => {
  const { file, host, planned, retire, saved } = await retirable(spare);
  rmSync(join(host.parts, beside));
  rmSync(join(host.records, 'spare.json'));
  const [release] = await planned();
  expect(release).toMatchObject({ action: 'release', key: 'source/spare' });
  expect(release).not.toHaveProperty('privileged');
  expect(await retire({ reviewed: [release] })).toEqual({
    kind: 'applied',
    results: [{ after: nowhere, key: 'source/spare', outcome: 'verified', state: null }],
  });
  expect(statSync(file).isFile() && statSync(saved).isFile()).toBe(true);
});

test('an applied retirement is verified when the file and the record are gone', async () => {
  const { host, planned, retire } = await retirable();
  writeFileSync(join(host.parts, 'vendor.list'), 'deb https://example.org/vendor trixie main');
  const reviewed = await planned();
  expect(await retire({ reviewed })).toEqual({
    kind: 'applied',
    results: [{ after: nowhere, key: 'source/tools', outcome: 'verified', state: null }],
  });
  expect(readdirSync(host.parts)).toEqual(['vendor.list']);
  expect(readdirSync(host.records)).toEqual([]);
});

test('a retirement deletes nothing when its plan changed, stopped or came too late', async () => {
  const node = await retirable();
  const { change, drop, file, host, managed, planned, reports, retire, saved } = node;
  const reviewed = await planned();
  const before = readFileSync(saved, 'utf8');
  // The first plan of an apply still agrees, and the one right before the change does not.
  const meanwhile = (lists: SourceHost['lists']) => {
    let asked = 0;
    host.lists = async (...args) => ((asked += 1) > 1 ? lists(...args) : 'complete');
  };
  meanwhile(async () => 'incomplete');
  expect(await retire({ reviewed })).toMatchObject({ kind: 'stale' });
  meanwhile(async () => undefined);
  expect(await retire({ reviewed })).toMatchObject({
    kind: 'blocked',
    reason: 'Cannot read the package lists of the source tools.',
  });
  host.lists = async () => 'complete';
  reports[alone] = offer('1.0', signed);
  expect(await drop(['tool'], managed, { reviewed })).toMatchObject({
    kind: 'blocked',
    reason: expect.stringContaining('tool:arm64'),
  });
  expect(await change({}, { ...request, managed, reviewed }, { startWithin: 0 })).toMatchObject({
    kind: 'blocked',
    reason: expect.stringContaining('time to start'),
  });
  expect(readFileSync(saved, 'utf8')).toBe(before);
  expect(statSync(file).isFile()).toBe(true);
});

test.each([
  ['changed', 'blocked', ({ file }: { file: string }) => writeFileSync(file, 'other')],
  [
    'is gone with its record',
    'stale',
    ({ file, saved }: { file: string; saved: string }) =>
      [file, saved].forEach((path) => rmSync(path)),
  ],
] as const)(
  'a source that %s while the apply gathers its evidence is left as it is: %s',
  async (_case, kind, change) => {
    const { file, host, planned, retire, saved } = await retirable();
    const reviewed = await planned();
    const { view } = host;
    const left = () =>
      [file, saved].map((path) => (existsSync(path) ? readFileSync(path, 'utf8') : null));
    let views = 0;
    let changed: ReturnType<typeof left> = [];
    host.view = async (...args) => {
      views += 1;
      // Each plan reads two sets, and the second plan of an apply looked at the file before this one.
      if (views === 3) {
        change({ file, saved });
        changed = left();
      }
      return view(...args);
    };
    expect(await retire({ reviewed })).toMatchObject({ kind });
    expect(changed).toHaveLength(2);
    expect(left()).toEqual(changed);
  },
);

test('a retirement that cannot be marked fails, and nothing is deleted', async () => {
  const { file, host, planned, retire, saved } = await retirable();
  const before = readFileSync(saved, 'utf8');
  const reviewed = await planned();
  chmodSync(host.records, 0o555);
  const reply = await retire({ reviewed });
  chmodSync(host.records, 0o755);
  expect(reply).toMatchObject({
    kind: 'applied',
    results: [{ outcome: 'failed', reason: expect.stringContaining('Nothing was deleted') }],
  });
  expect(readFileSync(saved, 'utf8')).toBe(before);
  expect(statSync(file).isFile()).toBe(true);
});

/** Stop a retirement after its mark, while the source file is still in place. */
async function interrupted() {
  const node = await retirable();
  const reviewed = await node.planned();
  chmodSync(node.host.parts, 0o555);
  const reply = await node.retire({ reviewed });
  chmodSync(node.host.parts, 0o755);
  expect(reply).toMatchObject({ kind: 'applied', results: [{ outcome: 'uncertain' }] });
  return { ...node, lost: reviewed };
}

test('a retirement that stopped after its mark is planned again with the file in place', async () => {
  const { file, lost, planned, retire, saved } = await interrupted();
  expect(await retire({ lost })).toMatchObject({ confirmed: [], steps: [{ action: 'retire' }] });
  const again = await planned();
  expect(again).toMatchObject([
    {
      action: 'retire',
      before: { active: { uri: tools.uri }, lists: 'complete', pending: expect.any(String) },
    },
  ]);
  expect(await retire({ reviewed: again })).toMatchObject({ results: [{ outcome: 'verified' }] });
  expect(() => statSync(file)).toThrow();
  expect(() => statSync(saved)).toThrow();
});

test('a retirement that stopped after the file was deleted needs no evidence to finish', async () => {
  const { calls, drop, file, lost, managed, retire, saved, views } = await interrupted();
  rmSync(file);
  calls.length = 0;
  views.length = 0;
  expect(await retire({ lost })).toMatchObject({ confirmed: [] });
  // Apt already stopped reading the source, so a selected package cannot keep it.
  const again = await drop(['tool'], managed);
  expect(again).toMatchObject({
    steps: [
      {
        action: 'retire',
        before: { active: null, lists: 'none', packages: {}, pending: expect.any(String) },
      },
    ],
  });
  expect([...calls, ...views]).toEqual([]);
  expect(
    await drop(['tool'], managed, { reviewed: 'steps' in again ? again.steps : [] }),
  ).toMatchObject({ results: [{ outcome: 'verified', state: null }] });
  expect(() => statSync(saved)).toThrow();
});

test('a lost retirement is confirmed only when both the file and the record are gone', async () => {
  const { file, lost, retire, saved } = await interrupted();
  rmSync(saved);
  expect(await retire({ lost })).toMatchObject({ confirmed: [], kind: 'blocked' });
  rmSync(file);
  expect(await retire({ lost })).toMatchObject({
    confirmed: [{ after: nowhere, key: 'source/tools', state: null }],
    steps: [],
  });
});

test('a lost release of a source is never confirmed and is proposed again', async () => {
  const { file, planned, retire, saved } = await retirable();
  rmSync(file);
  rmSync(saved);
  const lost = await planned();
  expect(lost).toMatchObject([{ action: 'release' }]);
  expect(await retire({ lost })).toMatchObject({ confirmed: [], steps: lost });
});

test('a source that is declared again after a retirement began is written and refreshed again', async () => {
  for (const isGone of [false, true]) {
    // eslint-disable-next-line no-await-in-loop
    const { change, file, managed, preview } = await interrupted();
    if (isGone) {
      rmSync(file);
    }
    // eslint-disable-next-line no-await-in-loop
    const reviewed = await preview(tools, managed);
    expect(reviewed).toMatchObject([
      {
        action: 'source',
        before: { active: isGone ? null : { uri: tools.uri }, pending: expect.any(String) },
      },
    ]);
    // eslint-disable-next-line no-await-in-loop
    expect(await change(groups(), { ...request, managed, reviewed })).toMatchObject({
      results: [{ outcome: 'verified', state: managed['source/tools'] }],
    });
    expect(readFileSync(file, 'utf8')).toContain(tools.uri);
    // eslint-disable-next-line no-await-in-loop
    expect(await preview(tools, managed)).toMatchObject([{ key: 'tool:arm64' }]);
  }
});

test('a retirement that began does not hide an unexpected change of the source file', async () => {
  const { file, retire } = await interrupted();
  writeFileSync(file, 'other');
  expect(await retire()).toMatchObject({ kind: 'blocked' });
});

test('the task is refused until every dropped source is retired', async () => {
  const { change, file, managed, reports, retire, saved, task } = await retirable();
  const update = async (input: object = { base: { packages: ['tool'] } }) =>
    task(input, {
      allowApply: true,
      input: {},
      known: {},
      managed: { ...managed, 'tool:arm64': record },
      name: 'update',
      otherGroups: {},
      preview: true,
      schedule: null,
      settings: {},
    });
  const first = {
    kind: 'blocked',
    reason:
      'No group declares the source tools any more. Preview a plan for this Node and apply it first.',
  };
  expect(await update()).toEqual(first);
  expect(await update(groups(spare))).toEqual(first);
  reports[alone] = offer('1.0', signed);
  expect(await update({})).toEqual(first);
  const stopped = await change(
    { base: { packages: ['tool'] } },
    { ...request, managed: { ...managed, 'tool:arm64': record } },
  );
  expect(await update()).toEqual({
    kind: 'blocked',
    reason: 'reason' in stopped ? stopped.reason : undefined,
  });
  rmSync(file);
  rmSync(saved);
  expect(await update()).toEqual(first);
  expect(await retire()).toMatchObject({ steps: [{ action: 'release' }] });
});

test.each([
  [
    'dpkg has unfinished work',
    'install ok half-configured',
    gone('tool'),
    /^dpkg has unfinished work: .* Repair it first\.$/u,
  ],
  [
    'apt would do more than uninstall',
    ok,
    gone('tool', 'kept'),
    /^Apt would remove kept:arm64, .* Hand back the package whose uninstall causes it\.$/u,
  ],
])(
  'the task gives the reason of a plan for dropped sources that stops because %s',
  async (_case, status, simulation, reason) => {
    const { drop, reports, task, verify } = fixture({
      packages: [
        ['kept', 'arm64', ok, '1.0'],
        ['tool', 'arm64', status, '1.0'],
      ],
      simulations: { 'install tool:arm64-': simulation },
    });
    const managed = { ...(await verify(tools)), 'tool:arm64': record };
    reports[alone] = offer('1.0', signed);
    const stopped = await drop([], managed);
    expect(stopped).toMatchObject({ kind: 'blocked', reason: expect.stringMatching(reason) });
    expect(
      await task(
        { base: { packages: [] } },
        {
          allowApply: true,
          input: {},
          known: {},
          managed,
          name: 'update',
          otherGroups: {},
          preview: true,
          schedule: null,
          settings: {},
        },
      ),
    ).toEqual({ kind: 'blocked', reason: 'reason' in stopped ? stopped.reason : undefined });
  },
);

test('a handback leaves every source and its record alone', async () => {
  const { calls, drop, file, managed, saved, views } = await retirable();
  const before = [file, saved].map((path) => readFileSync(path, 'utf8'));
  const packages = { ...managed, 'tool:arm64': record };
  const back = await drop([], packages, { handBack: true });
  expect(back).toMatchObject({ steps: [{ action: 'hand-back', key: 'tool:arm64' }] });
  const reviewed = 'steps' in back ? back.steps : [];
  expect(await drop([], packages, { handBack: true, reviewed })).toMatchObject({
    results: [{ key: 'tool:arm64', outcome: 'verified', state: null }],
  });
  expect([file, saved].map((path) => readFileSync(path, 'utf8'))).toEqual(before);
  expect(views).toEqual([]);
  expect(calls.some(([program]) => program!.startsWith('apt'))).toBe(false);
});

test('a scheduled upgrade rechecks source paths before letting apt change a package', async () => {
  const { apt, host, task, verify } = fixture({
    candidates: { 'tool:arm64': { version: '2.0' } },
    simulations: {
      'install tool:arm64': demo(
        'Inst tool [1.0] (2.0 Lab:lab [arm64])',
        '1 upgraded, 0 newly installed, 0 to remove',
      ),
    },
  });
  const options = {
    allowApply: true,
    input: {},
    known: {},
    managed: { ...(await verify(tools)), 'tool:arm64': record },
    name: 'update',
    otherGroups: {},
    preview: false,
    schedule: 'nightly',
    scheduleNamesNode: true,
    settings: {},
  } as const;
  const planned = await task(groups(), options);
  if (planned.kind !== 'items' || !planned.items[0]?.action) {
    throw new Error(JSON.stringify(planned));
  }
  let allowed: boolean | undefined;
  apt.run = async (_operands, { check }) => {
    host.paths = async () => undefined;
    allowed = await check(listed(...both('tool', '1.0', '2.0')));
    return ran();
  };
  const reply = await task(groups(), { ...options, item: planned.items[0] });
  expect(allowed).toBe(false);
  expect(reply).toMatchObject({
    result: { outcome: 'failed', reason: expect.stringContaining('apt source paths') },
  });
});

test('a change of source paths while apt waits for its lock stops the reviewed uninstall', async () => {
  const { apt, drop, host, reports, verify } = fixture({
    simulations: { 'install tool:arm64-': gone('tool') },
  });
  const managed = { ...(await verify(tools)), 'tool:arm64': record };
  reports[alone] = offer('1.0', signed);
  const planned = await drop([], managed);
  const reviewed = 'steps' in planned ? planned.steps : [];
  expect(reviewed).toMatchObject([{ action: 'uninstall' }]);
  let allowed: boolean | undefined;
  apt.run = async (_operands, { check }) => {
    host.paths = async () => undefined;
    allowed = await check(listed('tool 1.0 arm64 none > - - none **REMOVE**'));
    return ran();
  };
  const result = await drop([], managed, { reviewed });
  expect(allowed).toBe(false);
  expect(result).toMatchObject({
    kind: 'blocked',
    reason: expect.stringContaining('apt source paths'),
  });
});

test('an applied uninstall for a dropped source removes its package and keeps the source', async () => {
  const world = {
    packages: [['tool', 'arm64', ok, '1.0']] as World['packages'],
    simulations: { 'install tool:arm64-': gone('tool') },
  };
  const { apt, drop, file, reports, verify } = fixture(world);
  const own = await verify(tools);
  const managed = { ...own, 'tool:arm64': record };
  reports[alone] = offer('1.0', signed);
  const planned = await drop([], managed);
  apt.run = async (operands, { check }) => {
    expect(operands).toEqual(['tool:arm64-']);
    expect(await check(listed('tool 1.0 arm64 none > - - none **REMOVE**'))).toBe(true);
    world.packages[0] = ['tool', 'arm64', 'deinstall ok config-files', '1.0'];
    return ran();
  };
  const reviewed = 'steps' in planned ? planned.steps : [];
  expect(await drop([], managed, { reviewed })).toMatchObject({
    results: [{ key: 'tool:arm64', outcome: 'verified', state: null }],
  });
  expect(statSync(file).isFile()).toBe(true);
  expect(await drop([], own)).toMatchObject({
    steps: [{ action: 'retire', key: 'source/tools' }],
  });
});

/** Answer the programs that the real host starts, and record each call. */
function programs(
  answer: (args: string[], argv0?: string) => string | undefined,
  errors = () => '',
) {
  const spawned: string[][] = [];
  const spawn = vi.spyOn(Bun, 'spawn').mockImplementation(((
    args: string[],
    options: { argv0?: string },
  ) => {
    spawned.push(args);
    const stdout = answer(args, options.argv0);
    return { exited: Promise.resolve(stdout === undefined ? 100 : 0), stderr: errors(), stdout };
  }) as never);
  onTestFinished(() => {
    spawn.mockRestore();
    vi.unstubAllEnvs();
  });
  return spawned;
}

test('a successful apt-config report cannot establish paths when it skipped configuration', async () => {
  const { host, change } = fixture();
  let errors = 'N: Ignoring an obsolete file.\n';
  programs(
    (_args, program) => `BIN='${program}'\nMAIN='/etc/apt/sources.list'\nPARTS='${host.parts}/'`,
    () => errors,
  );
  host.paths = repositories.paths;
  expect(await change(groups(), request)).toMatchObject({ kind: 'planned' });
  errors += 'W: Unable to read /etc/apt/apt.conf.d/private - open (13: Permission denied)\n';
  const stopped = await change(groups(), request);
  expect(stopped).toMatchObject({
    kind: 'blocked',
    reason: expect.stringContaining('read apt configuration'),
  });
  expect(JSON.stringify(stopped)).not.toContain('private');
});

test('apt resolves both paths as each program would, without evaluating quoted filenames', async () => {
  const parts = '/etc/apt/sources.list.d';
  const defaults = String.raw`MAIN='/srv/operator'\''s archive.list'
PARTS='/etc/apt/sources.list.d/'`;
  let changed: string | undefined = defaults;
  let target = 'apt-get';
  const calls = programs((_args, program) => {
    const report = program === target ? changed : defaults;
    return report === undefined ? undefined : `BIN='${program}'\n${report}`;
  });
  expect(await repositories.paths()).toEqual({ main: "/srv/operator's archive.list", parts });
  expect(calls).toHaveLength(3);
  expect(calls.every(([program]) => program === 'apt-config')).toBe(true);
  for (target of ['apt-get', 'apt-cache']) {
    for (changed of [
      undefined,
      "MAIN='/srv/list'",
      defaults.replace('operator', 'another'),
      defaults.replace('/etc/apt/', '/srv/other/'),
      defaults.replace('/etc/apt/', ''),
      `${defaults}\nEXTRA='unexpected'`,
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await repositories.paths()).toBeUndefined();
    }
  }
});

test('the priority on the line of a version counts, in every form that apt prints', () => {
  const installed = `tool:
  Installed: 1.0
  Candidate: 2.0
  Version table:
     2.0 500 (phased 10%)
              1 https://user:secret@example.com/tools stable/main arm64 Packages
 *** 1.0 100
        100 /var/lib/dpkg/status
other:armhf:
  Installed: (none)
  Candidate: (none)
  Version table:`;
  const listedOnly = `tool:
  Installed: (none)
  Candidate: 2.0
  Version table:
     2.0 500 (phased 10%)
              1 https://user:secret@example.com/tools stable/main arm64 Packages
     2.0 -1
             -1 https://example.org/debian trixie/main arm64 Packages`;
  expect(readPolicies(installed, listedOnly, 'arm64')).toEqual(
    new Map([
      [
        'tool:arm64',
        {
          candidate: '2.0',
          offers: new Map([
            [
              '2.0',
              {
                origins: [
                  'https://example.com/tools stable/main arm64 Packages',
                  'https://example.org/debian trixie/main arm64 Packages',
                ],
                priority: 500,
              },
            ],
          ]),
        },
      ],
      ['other:armhf', { offers: new Map() }],
    ]),
  );
  expect(readPolicies('', '', 'arm64')).toEqual(new Map());
  for (const broken of [
    'tool:\n  Installed: 1.0',
    installed.replace('2.0 500', '2.0 high'),
    installed.replace('  Candidate: 2.0\n', ''),
  ]) {
    expect(readPolicies(broken, '', 'arm64')).toBeUndefined();
    expect(readPolicies('', broken, 'arm64')).toBeUndefined();
  }
});

test('a set of sources is read through a private folder of links that is removed again', async () => {
  const temporary = makeScratchDirectory('links');
  vi.stubEnv('TMPDIR', temporary);
  const seen: { links: string[]; mode: number }[] = [];
  const shown = policy('1.0', [['1.0', 500, archive]]);
  let answer: string | undefined = shown;
  const spawned = programs((args) => {
    const folder = args.find((arg) => arg.startsWith('Dir::Etc::sourceparts='))!.split('=')[1]!;
    const links = readdirSync(folder)
      .toSorted()
      .map((name) => readlinkSync(join(folder, name)));
    seen.push({ links, mode: statSync(folder).mode & 0o777 });
    return answer;
  });
  const files = ['/etc/apt/sources.list.d/a.list', '/etc/apt/sources.list.d/b.sources'];
  expect(await repositories.view(files, ['tool:arm64'], 'arm64')).toEqual(
    readPolicies(shown, shown, 'arm64'),
  );
  expect(seen).toEqual([
    { links: files, mode: 0o700 },
    { links: files, mode: 0o700 },
  ]);
  expect(spawned.map((args) => args.includes('Dir::State::status=/dev/null'))).toEqual([
    false,
    true,
  ]);
  for (const args of spawned) {
    expect(args.slice(-2)).toEqual(['policy', 'tool:arm64']);
    expect(args.join(' ')).toContain('-o Dir::Cache::pkgcache= -o Dir::Cache::srcpkgcache=');
    expect(args).toContain('Dir::Etc::sourcelist=/dev/null');
  }
  spawned.length = 0;
  const many = Array.from({ length: 257 }, (_, index) => `p${index}:arm64`);
  await repositories.view(files, many, 'arm64', { main: '/srv/ordinary.list' });
  expect(spawned).toHaveLength(4);
  expect(spawned.every((args) => args.includes('Dir::Etc::sourcelist=/srv/ordinary.list'))).toBe(
    true,
  );
  expect(seen.at(-1)!.links).toEqual(files);
  answer = undefined;
  expect(await repositories.view(files, ['tool:arm64'], 'arm64')).toBeUndefined();
  expect(readdirSync(temporary)).toEqual([]);
  // Two files with one name cannot both be shown, so nothing is read.
  spawned.length = 0;
  expect(await repositories.view(['/a/x.list', '/b/x.list'], ['tool:arm64'], 'arm64')).toBe(
    undefined,
  );
  expect(spawned).toEqual([]);
  expect(readdirSync(temporary)).toEqual([]);
});

test.each([
  ['only the other sources have', ['sources.list'], 'planned', [alone]],
  ['every source has', ['sources.list', alone], 'planned', []],
  ['only the dropped source has', [alone], 'blocked', []],
])(
  'a default release that %s is cleared at most to read a dropped source alone',
  async (_case, matching, kind, expected) => {
    const { drop, host, verify } = fixture();
    const managed = await verify(tools);
    const cleared: string[] = [];
    // Apt refuses a default release that none of the sources in view has.
    programs((args) => {
      const folder = args.find((arg) => arg.startsWith('Dir::Etc::sourceparts='))!.split('=')[1]!;
      const set = readdirSync(folder).join(' ') || 'sources.list';
      if (args.includes('APT::Default-Release=')) {
        cleared.push(set);
      } else if (!matching.includes(set)) {
        return undefined;
      }
      return offer('1.0', set === alone ? signed : archive).listed;
    });
    host.view = repositories.view;
    expect(await drop(['tool'], managed)).toMatchObject({
      kind,
      ...(kind === 'planned' ? { steps: [{ action: 'retire', key: 'source/tools' }] } : {}),
    });
    expect([...new Set(cleared)]).toEqual(expected);
  },
);

test('apt names the source files with a list that it does not trust', async () => {
  let warnings = '';
  let report: string | undefined = [
    'yes\t/etc/apt/sources.list:1',
    'no\t/etc/apt/sources.list.d/open.list:2',
    'no\t/etc/apt/sources.list.d/open.list:3',
  ].join('\n');
  programs(
    () => report,
    () => warnings,
  );
  expect(await repositories.untrusted()).toEqual(['/etc/apt/sources.list.d/open.list']);
  // The same list in a second file is only in a warning.
  warnings =
    'W: Target Packages (main/binary-arm64/Packages) is configured multiple times in /etc/apt/sources.list.d/open.list:2 and /etc/apt/sources.list.d/twin.list:1\n';
  expect(await repositories.untrusted()).toEqual([
    '/etc/apt/sources.list.d/open.list',
    '/etc/apt/sources.list.d/twin.list',
  ]);
  report = '';
  expect(await repositories.untrusted()).toEqual([]);
  report = 'unknown';
  expect(await repositories.untrusted()).toBeUndefined();
  report = undefined;
  expect(await repositories.untrusted()).toBeUndefined();
});

test('a trusted entry that a second file repeats does not put that file under suspicion', async () => {
  const [mixed, twin] = ['/etc/apt/sources.list.d/mixed.list', '/etc/apt/sources.list.d/twin.list'];
  programs(
    () => `no\t${mixed}:1\nyes\t${mixed}:2`,
    () =>
      `W: Target Packages (main/binary-arm64/Packages) is configured multiple times in ${mixed}:2 and ${twin}:1\n`,
  );
  expect(await repositories.untrusted()).toEqual([mixed]);
});

test('the lists of one source are incomplete when one is missing, and unknown when apt cannot say', async () => {
  let report: string | undefined =
    '/nonexistent/main_binary-arm64_Packages\tmain/binary-arm64/Packages\tarm64';
  const spawned = programs(() => report);
  const scope = { architectures: ['arm64'], components: ['main'] };
  expect(await repositories.lists('/parts/x.sources', scope)).toBe('incomplete');
  expect(spawned.every((args) => args.includes('Dir::Etc::sourcelist=/parts/x.sources'))).toBe(
    true,
  );
  expect(spawned.some((args) => args.includes('Trusted: yes'))).toBe(true);
  report = undefined;
  expect(await repositories.lists('/parts/x.sources', scope)).toBeUndefined();
});
