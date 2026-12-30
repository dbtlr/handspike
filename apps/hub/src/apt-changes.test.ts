import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { aptChanges } from '../../../examples/inventory/recipes/apt-changes.js';
import { readArchive } from '../../../examples/inventory/recipes/apt-native.js';
import type { Reader } from '../../../examples/inventory/recipes/apt-native.js';
import type { AptRun, RunApt } from '../../../examples/inventory/recipes/apt-transaction.js';

// The reports below have the form that apt 3.0.4 on Debian 13 and apt 3.2.2 on Ubuntu 26.04 print.
// Debian order of the versions used here, oldest first.
const order = ['1.0', '2.0', '9.0', '1:1.0'];

type World = {
  /** The paths in an archive, by its file. Otherwise a package has a folder of its own. */
  archives: Record<string, string[]>;
  /** The paths of an installed package, by name. */
  paths: Record<string, string[]>;
  /** `apt-cache policy` candidates by key; `phased` marks one that is released in phases. */
  candidates: Record<string, { version: string; phased?: boolean; statusOnly?: boolean }>;
  essential: string[];
  /** The fields of each dpkg-query line: name, architecture, status and, when known, version. */
  packages: [string, string, string, string?][];
  /** Simulation bodies by their operands, or `upgrade`. */
  simulations: Record<string, string>;
};
const ok = 'install ok installed';
const nothing = '0 upgraded, 0 newly installed, 0 to remove and 60 not upgraded.';

const own = (name: string, arch: string) => ['/usr', '/usr/share', `/usr/share/${name}-${arch}`];

function setup(world: Partial<World>) {
  const {
    archives = {},
    candidates = {},
    essential = [],
    packages = [],
    paths = {},
    simulations = {},
  } = world;
  const calls: string[][] = [];
  let delay = 0;
  const broken = new Set<string>();
  const files = new Map([
    ['/lists/main', 1],
    ['/var/lib/dpkg/status', 1],
  ]);
  const read = async (args: string[]): Promise<string | undefined> => {
    calls.push(args);
    const [program, ...rest] = args;
    if (broken.has(program!) || rest.some((arg) => broken.has(arg))) {
      return undefined;
    }
    if (rest[0] === '--print-architecture') {
      await Bun.sleep(delay);
      return 'arm64';
    }
    if (rest[0] === '--compare-versions') {
      const [left, right] = [order.indexOf(rest[1]!), order.indexOf(rest[3]!)];
      const holds = { eq: left === right, gt: left > right, lt: left < right }[rest[2]!];
      return holds ? '' : undefined;
    }
    if (program === '/bin/bash') {
      const file = rest.at(-1)!;
      const [name, , arch] = file.replace('/a/', '').replace('.deb', '').split('_');
      return ['', ...(archives[file] ?? own(name!, arch!))].map((path) => `.${path}`).join('\n');
    }
    if (program === 'dpkg-query' && rest.some((arg) => arg.includes('db-fsys'))) {
      return packages
        .map(([name, arch]) =>
          [`=${name}:${arch}`, ' /.', ...(paths[name] ?? own(name, arch)).map((p) => ` ${p}`)].join(
            '\n',
          ),
        )
        .join('\n');
    }
    if (program === 'dpkg-query') {
      return rest.some((arg) => arg.includes('Essential'))
        ? packages
            .map(([name, arch]) => `${essential.includes(name) ? 'yes' : 'no'}no\t${name}\t${arch}`)
            .join('\n')
        : packages.map((line) => [...line, ''].slice(0, 4).join('\t')).join('\n');
    }
    if (rest.includes('indextargets')) {
      return rest.includes('Optional: yes') ? '' : '/lists/main';
    }
    if (program === 'apt-cache') {
      return rest
        .slice(rest.indexOf('policy') + 1)
        .flatMap((key) => {
          const found = candidates[key];
          const source = found?.statusOnly
            ? '        100 /var/lib/dpkg/status'
            : '        500 https://example.com/debian stable/main arm64 Packages';
          return found
            ? [
                `${key.replace(/:arm64$/u, '')}:`,
                `  Candidate: ${found.version}`,
                '  Version table:',
                `     ${found.version} 500${found.phased ? ' (phased 10%)' : ''}`,
                source,
              ]
            : [];
        })
        .join('\n');
    }
    return { install: nothing, ...simulations }[
      rest.slice(rest.indexOf('--simulate') + 1).join(' ')
    ];
  };
  const reader: Reader = {
    modified: async (file) => files.get(file),
    read,
    release: async () => undefined,
  };
  /** What apt does when the recipe runs it. The test decides. */
  const apt: { run: RunApt } = {
    run: async () => {
      throw new Error('apt must not run');
    },
  };
  const change = aptChanges(reader, async (...args) => apt.run(...args), {
    everyMs: 5,
    forMs: 50,
  });
  const plan = async (
    packagesByGroup: Record<string, string[]>,
    managed = {},
    handBack = false,
  ) => {
    const reply = await change(
      Object.fromEntries(Object.entries(packagesByGroup).map(([k, v]) => [k, { packages: v }])),
      { handBack, managed },
    );
    // Every plan of this recipe asks for exact review.
    expect(reply).toHaveProperty('exact', true);
    if (!('exact' in reply)) {
      return reply;
    }
    const { exact: _, ...rest } = reply;
    return rest;
  };
  /** Let dpkg take this long to name its architecture, once per listing. */
  const slow = (ms: number) => {
    delay = ms;
  };
  return { apt, broken, calls, change, files, plan, slow };
}
const record = { adopted: false, sources: ['old'], version: '1.0' };
type Reply = Awaited<ReturnType<ReturnType<typeof setup>['plan']>>;
const step = (reply: Reply, key: string) =>
  'steps' in reply ? reply.steps?.find((s) => s.key === key) : undefined;

test('one preview covers an install, an upgrade across an epoch, their new dependency and an adoption', async () => {
  const { calls, plan } = setup({
    candidates: {
      'app:arm64': { version: '1.0' },
      'epoch:arm64': { version: '1:1.0' },
      'kept:arm64': { version: '2.0' },
      'tool+:arm64': { version: '1.0' },
    },
    packages: [
      ['epoch', 'arm64', ok, '9.0'],
      ['kept', 'all', ok, '2.0'],
    ],
    simulations: {
      'install app:arm64 epoch:arm64 tool+:arm64': `The following NEW packages will be installed:
  app newlib tool+
1 upgraded, 3 newly installed, 0 to remove and 59 not upgraded.
Inst newlib (1.0 Lab:lab, Lab:lab-security [all]) [app:arm64 ]
Inst app (1.0 Lab:lab [arm64]) []
Inst epoch [9.0] (1:1.0 Lab:lab [arm64])
Inst tool+ (1.0 Lab:lab [arm64])
Conf newlib (1.0 Lab:lab [all])
Conf app (1.0 Lab:lab [arm64])
Conf epoch (1:1.0 Lab:lab [arm64])
Conf tool+ (1.0 Lab:lab [arm64])`,
    },
  });
  const reply = await plan({ base: ['app', 'epoch', 'kept'], more: ['tool+', 'app:arm64'] });
  const missing = { architecture: 'arm64', held: false, status: 'missing' };
  expect(reply).toStrictEqual({
    kind: 'planned',
    steps: [
      {
        action: 'install',
        before: missing,
        key: 'app:arm64',
        privileged: true,
        proposed: { architecture: 'arm64', version: '1.0' },
        reason: 'Selected by base, more. This brings it under management.',
      },
      {
        action: 'upgrade',
        before: { architecture: 'arm64', held: false, status: 'installed', version: '9.0' },
        key: 'epoch:arm64',
        privileged: true,
        proposed: { architecture: 'arm64', version: '1:1.0' },
        reason: 'Selected by base. This brings it under management.',
      },
      {
        action: 'adopt',
        before: { architecture: 'all', held: false, status: 'installed', version: '2.0' },
        key: 'kept:arm64',
        reason: 'Selected by base. This brings it under management.',
      },
      {
        action: 'install',
        before: missing,
        key: 'tool+:arm64',
        privileged: true,
        proposed: { architecture: 'arm64', version: '1.0' },
        reason: 'Selected by more. This brings it under management.',
      },
      {
        action: 'install',
        before: { ...missing, architecture: 'all' },
        key: 'newlib:arm64',
        privileged: true,
        proposed: { architecture: 'all', version: '1.0' },
        reason: 'Apt adds it for this plan. It stays unmanaged.',
      },
    ],
  });
  const apt = calls.filter(([program]) => program!.startsWith('apt'));
  for (const args of apt) {
    expect(args.join(' ')).toContain('Dir::Cache::pkgcache= -o Dir::Cache::srcpkgcache=');
    // A Node that purges by default would delete configuration, and the list of apt does not tell.
    // Three other settings hide the warning about protected packages, or end apt before it simulates.
    for (const setting of [
      'APT::Get::Purge=false',
      'APT::Get::Download-Only=false',
      'APT::Get::Assume-Yes=false',
      'quiet=1',
    ]) {
      expect(args.includes('--simulate')).toBe(args.includes(setting));
    }
    expect(args.some((arg) => ['--simulate', 'policy', 'indextargets'].includes(arg))).toBe(true);
  }
});

test('a converged list has no action, asks apt for nothing and is not blocked', async () => {
  const { calls, plan } = setup({
    candidates: {
      'app:arm64': { version: '1.0' },
      'local:arm64': { statusOnly: true, version: '2.0' },
    },
    packages: [
      ['app', 'arm64', ok, '1.0'],
      ['local', 'arm64', ok, '2.0'],
    ],
  });
  const reply = await plan(
    { base: ['app', 'local'] },
    { 'app:arm64': record, 'local:arm64': record },
  );
  expect(reply).toMatchObject({
    kind: 'planned',
    steps: [
      { action: null, reason: 'Selected by base.' },
      {
        action: null,
        reason:
          'Selected by base. Version changed locally from 1.0. Apt has no candidate from an index.',
      },
    ],
  });
  expect(calls.filter((args) => args.includes('--simulate')).map((args) => args.at(-1))).toEqual([
    'install',
  ]);
});

test('a dropped selection is uninstalled, and a replacement that apt would install is shown', async () => {
  const { plan } = setup({
    packages: [
      ['gone', 'arm64', 'deinstall ok config-files', '1.0'],
      ['impl-a', 'arm64', ok, '1.0'],
    ],
    simulations: {
      'install impl-a:arm64-': `0 upgraded, 1 newly installed, 1 to remove and 60 not upgraded.
Inst impl-b (1.0 Lab:lab [arm64])
Remv impl-a [1.0]
Conf impl-b (1.0 Lab:lab [arm64])`,
    },
  });
  const managed = { 'gone:arm64': record, 'impl-a:arm64': { ...record, adopted: true } };
  const reply = await plan({}, managed);
  expect(reply).toMatchObject({ kind: 'planned' });
  expect(step(reply, 'gone:arm64')).toMatchObject({ action: 'release' });
  expect(step(reply, 'impl-a:arm64')).toMatchObject({
    action: 'uninstall',
    privileged: true,
    proposed: null,
    reason: 'Last selection lost. Originally adopted. Last verified for old.',
  });
  expect(step(reply, 'impl-b:arm64')).toMatchObject({ action: 'install' });

  const back = await plan({}, managed, true);
  expect(step(back, 'gone:arm64')).toMatchObject({ action: 'release' });
  expect(step(back, 'impl-a:arm64')).toMatchObject({ action: 'hand-back' });
});

// eslint-disable-next-line no-template-curly-in-string
const essentialQuery = '-f=${Essential}${Protected}\\t${Package}\\t${Architecture}\\n';
const demo = (body: string, counts: string) => `${counts} and 60 not upgraded.\n${body}`;
test.each([
  [
    'an upgrade of an undeclared package',
    demo(
      'Inst lib [1.0] (2.0 Lab:lab [arm64])\nInst app (1.0 Lab:lab [arm64])',
      '1 upgraded, 1 newly installed, 0 to remove',
    ),
    'lib:arm64',
    'upgrade',
    'Apt would upgrade lib:arm64, which no group selects.',
  ],
  [
    'a removal of an undeclared package',
    demo(
      'Remv lib [1.0]\nInst app (1.0 Lab:lab [arm64])',
      '0 upgraded, 1 newly installed, 1 to remove',
    ),
    'lib:arm64',
    'remove',
    'Apt would remove lib:arm64, which no group selects.',
  ],
  [
    'a removal of a selected package, even with its configuration',
    demo(
      'Purg other [1.0] [lib:arm64 ]\nInst app (1.0 Lab:lab [arm64])',
      '0 upgraded, 1 newly installed, 1 to remove',
    ),
    'other:arm64',
    'remove',
    'Apt would remove other:arm64, which a group selects.',
  ],
  [
    'a change of a package on hold',
    demo(
      'Inst held [1.0] (2.0 Lab:lab [arm64])\nInst app (1.0 Lab:lab [arm64])',
      '1 upgraded, 1 newly installed, 0 to remove',
    ),
    'held:arm64',
    'upgrade',
    'Apt would upgrade held:arm64, which is on hold.',
  ],
  [
    'a reinstallation of a selected package',
    demo(
      'Inst other [1.0] (1.0 Lab:lab [arm64])\nInst app (1.0 Lab:lab [arm64])',
      '0 upgraded, 1 newly installed, 1 reinstalled, 0 to remove',
    ),
    'other:arm64',
    'reinstall',
    'Apt would reinstall other:arm64, which a group selects.',
  ],
  [
    'a downgrade of an undeclared package',
    demo(
      'Inst new [2.0] (1.0 Lab:lab [arm64])\nInst app (1.0 Lab:lab [arm64])',
      '0 upgraded, 1 newly installed, 1 downgraded, 0 to remove',
    ),
    'new:arm64',
    'downgrade',
    'Apt would downgrade new:arm64, which no group selects.',
  ],
])(
  '%s stops the plan and shows the whole transaction',
  async (_case, report, key, action, reason) => {
    const { plan } = setup({
      candidates: {
        'app:arm64': { version: '1.0' },
        'held:arm64': { version: '2.0' },
        'other:arm64': { version: '1.0' },
      },
      packages: [
        ['held', 'arm64', 'hold ok installed', '1.0'],
        ['lib', 'arm64', ok, '1.0'],
        ['new', 'arm64', ok, '2.0'],
        ['other', 'arm64', ok, '1.0'],
      ],
      simulations: { 'install app:arm64': report },
    });
    const reply = await plan({ base: ['app', 'held', 'other'] });
    expect(reply).toMatchObject({ kind: 'blocked', reason });
    expect(step(reply, key)).toMatchObject({ action });
    // An action that always stops the plan never brings a package under management.
    if (action !== 'upgrade') {
      expect(step(reply, key)?.reason).not.toContain('under management');
    }
    expect(step(reply, 'app:arm64')).toMatchObject({
      action: 'install',
      reason: 'Selected by base. This brings it under management.',
    });
  },
);

test('the reviewed removal of an essential or held package is stopped or held', async () => {
  const { plan } = setup({
    essential: ['base-tool'],
    packages: [
      ['base-tool', 'arm64', ok, '1.0'],
      ['pinned', 'arm64', 'hold ok installed', '1.0'],
    ],
    simulations: {
      'install base-tool:arm64-': demo(
        'Remv base-tool [1.0]',
        '0 upgraded, 0 newly installed, 1 to remove',
      ),
    },
  });
  const managed = { 'base-tool:arm64': record, 'pinned:arm64': record };
  const reply = await plan({}, managed);
  expect(reply).toMatchObject({ reason: 'Apt would remove base-tool:arm64, which is essential.' });
  expect(step(reply, 'pinned:arm64')).toMatchObject({
    action: null,
    reason: expect.stringContaining('On hold in dpkg, so it stays installed and managed.'),
  });
  expect(step(await plan({}, managed, true), 'pinned:arm64')).toMatchObject({
    action: 'hand-back',
  });
});

// Apt protects more than dpkg marks, and says so only in the text before its simulation.
const warned = (names: string, body: string, counts: string) =>
  `WARNING: The following essential packages will be removed.
This should NOT be done unless you know exactly what you are doing!
${names}
${demo(body, counts)}`;
test.each([
  ['alone', '  core', undefined],
  ['beside another one', '  first core', undefined],
  ['because an essential package needs it', '  core (due to first)', undefined],
  ['in a form that nobody knows', 'core', 'cannot be read in full'],
])('a package that apt protects %s is not uninstalled', async (_case, names, other) => {
  const { plan } = setup({
    packages: [['core', 'arm64', ok, '1.0']],
    simulations: {
      'install core:arm64-': warned(
        names,
        'Remv core [1.0]',
        '0 upgraded, 0 newly installed, 1 to remove',
      ),
    },
  });
  const managed = { 'core:arm64': record };
  expect(await plan({}, managed)).toMatchObject({
    kind: 'blocked',
    reason: expect.stringContaining(other ?? 'Apt would remove core:arm64, which is essential.'),
  });
  expect(step(await plan({}, managed, true), 'core:arm64')).toMatchObject({ action: 'hand-back' });
});

test('an uninstall that would take a package that needs it stops the plan', async () => {
  const { plan } = setup({
    packages: [
      ['lib', 'arm64', ok, '1.0'],
      ['user', 'arm64', ok, '1.0'],
    ],
    simulations: {
      'install lib:arm64-': demo(
        'Remv user [1.0]\nRemv lib [1.0]',
        '0 upgraded, 0 newly installed, 2 to remove',
      ),
    },
  });
  const reply = await plan({}, { 'lib:arm64': record });
  expect(reply).toMatchObject({
    kind: 'blocked',
    reason: 'Apt would remove user:arm64, which no group selects.',
  });
  expect(step(reply, 'lib:arm64')).toMatchObject({ action: 'uninstall' });
});

test('holds and phased upgrades stay out of the request, and each says why', async () => {
  const upgrade = `Calculating upgrade...
The following upgrades have been deferred due to phasing:
  other-phased phased
The following packages have been kept back:
  ready
0 upgraded, 0 newly installed, 0 to remove and 3 not upgraded.`;
  const { calls, plan } = setup({
    candidates: {
      'held:arm64': { version: '2.0' },
      'phased:arm64': { phased: true, version: '2.0' },
      'ready:arm64': { phased: true, version: '2.0' },
    },
    packages: [
      ['absent', 'arm64', 'hold ok not-installed'],
      ['held', 'arm64', 'hold ok installed', '1.0'],
      ['phased', 'arm64', ok, '1.0'],
      ['ready', 'arm64', ok, '1.0'],
    ],
    simulations: {
      'install ready:arm64': demo(
        'Inst ready [1.0] (2.0 Lab:lab [arm64])\nConf ready (2.0 Lab:lab [arm64])',
        '1 upgraded, 0 newly installed, 0 to remove',
      ),
      upgrade,
    },
  });
  const reply = await plan(
    { base: ['absent', 'held', 'phased', 'ready'] },
    { 'phased:arm64': record },
  );
  expect(calls.filter((args) => args.includes('install')).map((args) => args.at(-1))).toEqual([
    'ready:arm64',
  ]);
  expect(step(reply, 'absent:arm64')).toMatchObject({
    action: null,
    reason: 'Selected by base. On hold in dpkg, so it is not installed.',
  });
  expect(step(reply, 'held:arm64')).toMatchObject({
    action: 'adopt',
    reason: 'Selected by base. This brings it under management. On hold in dpkg. 2.0 waits.',
  });
  expect(step(reply, 'phased:arm64')).toMatchObject({
    action: null,
    reason: 'Selected by base. The upgrade to 2.0 is phased and not offered to this machine yet.',
  });
  expect(step(reply, 'ready:arm64')).toMatchObject({ action: 'upgrade' });
});

test('an absent package that lost its selection and returns as a dependency gives up its record', async () => {
  const { plan } = setup({
    candidates: { 'app:arm64': { version: '1.0' } },
    packages: [['base', 'arm64', ok, '1.0']],
    simulations: {
      'install app:arm64': demo(
        'Inst lib (1.0 Lab:lab [arm64])\nInst app (1.0 Lab:lab [arm64])',
        '0 upgraded, 2 newly installed, 0 to remove',
      ),
    },
  });
  const reply = await plan({ base: ['app'] }, { 'lib:arm64': record });
  expect(step(reply, 'lib:arm64')).toMatchObject({
    action: 'install',
    reason: expect.stringContaining('Its record is retired.'),
  });
});

test('missing evidence gives a reason and never steps, while a handback still works', async () => {
  const managed = { 'old:arm64': record };
  const world: Partial<World> = {
    candidates: { 'app:arm64': { version: '1.0' } },
    packages: [['old', 'arm64', ok, '1.0']],
    simulations: {
      'install app:arm64 old:arm64-': demo(
        'Remv old [1.0]\nInst app (1.0 Lab:lab [arm64])',
        '0 upgraded, 1 newly installed, 1 to remove',
      ),
    },
  };
  const good = await setup(world).plan({ base: ['app'] }, managed);
  expect(good).toMatchObject({ kind: 'planned', steps: expect.any(Array) });

  const lost = setup(world);
  lost.files.delete('/lists/main');
  const unfinished = setup({
    ...world,
    packages: [
      ...world.packages!,
      ['half', 'arm64', 'install ok unpacked', '1.0'],
      ['bad', 'arm64', 'install reinstreq installed', '1.0'],
    ],
  });
  const failing = (what: string) => {
    const w = setup(world);
    w.broken.add(what);
    return w;
  };
  const cases: [ReturnType<typeof setup>, string][] = [
    [lost, 'package indexes are missing'],
    [unfinished, 'half:arm64 (unpacked), bad:arm64 (reinstreq)'],
    [failing('indextargets'), 'package indexes are missing or unreadable'],
    [failing('apt-cache'), 'candidate versions'],
    [failing('--simulate'), 'Apt cannot simulate any change'],
    [failing(essentialQuery), 'essential'],
  ];
  for (const [w, reason] of cases) {
    // eslint-disable-next-line no-await-in-loop
    expect(await w.plan({ base: ['app'] }, managed)).toStrictEqual({
      kind: 'blocked',
      reason: expect.stringContaining(reason),
    });
    // eslint-disable-next-line no-await-in-loop
    expect(step(await w.plan({ base: ['app'] }, managed, true), 'old:arm64')).toMatchObject({
      action: 'hand-back',
    });
  }
  const unread = failing('dpkg-query');
  expect(await unread.plan({}, managed, true)).toStrictEqual({
    kind: 'blocked',
    reason: 'Cannot read the dpkg package database.',
  });
});

test('a name that no index offers is reported and never handed to apt, which would match another', async () => {
  const { calls, plan } = setup({
    candidates: { 'libx1:arm64': { version: '1.0' } },
    packages: [['base', 'arm64', ok, '1.0']],
  });
  expect(await plan({ base: ['lib.1', 'virtual', 'libx1:armhf'] })).toStrictEqual({
    kind: 'blocked',
    reason:
      'Apt has no candidate from an index for lib.1:arm64, libx1:armhf, virtual:arm64. Check the names, the sources and the pins.',
  });
  expect(calls.some((args) => args.includes('--simulate'))).toBe(false);
});

const simple = 'Inst app (1.0 Lab:lab [arm64])\nConf app (1.0 Lab:lab [arm64])';
const one = '0 upgraded, 1 newly installed, 0 to remove';
test.each([
  ['has no total', simple],
  ['has a line it cannot read', demo(`${simple}\nInst other 1.0`, one)],
  ['counts more changes than it lists', demo(simple, '1 upgraded, 1 newly installed, 0 to remove')],
  [
    'counts more removals than it lists',
    demo(simple, '0 upgraded, 1 newly installed, 1 to remove'),
  ],
  [
    'configures a package that it does not install',
    demo(`${simple}\nConf half (1.0 Lab:lab [arm64])`, one),
  ],
  ['leaves out the request', demo('Inst other (1.0 Lab:lab [arm64])', one)],
  [
    'removes the requested package',
    demo('Remv app [1.0]', '0 upgraded, 0 newly installed, 1 to remove'),
  ],
  [
    'knows another installed version than dpkg',
    demo(
      `${simple}\nInst base [2.0] (9.0 Lab:lab [arm64])`,
      '1 upgraded, 1 newly installed, 0 to remove',
    ),
  ],
  [
    'names an installed package that dpkg lacks',
    demo(`${simple}\nRemv ghost [1.0]`, '0 upgraded, 1 newly installed, 1 to remove'),
  ],
  [
    'treats an installed package as new',
    demo(
      `${simple}\nInst base (9.0 Lab:lab [arm64])`,
      '0 upgraded, 2 newly installed, 0 to remove',
    ),
  ],
])('a simulation that %s cannot become steps', async (_case, report) => {
  const { plan } = setup({
    candidates: { 'app:arm64': { version: '1.0' } },
    packages: [['base', 'arm64', ok, '1.0']],
    simulations: { 'install app:arm64': report },
  });
  expect(await plan({ base: ['app'] })).toStrictEqual({
    kind: 'blocked',
    reason: expect.stringContaining('cannot be read in full or disagrees'),
  });
});

test('a foreign architecture has its own step, and no preview can be applied', async () => {
  const { change, plan } = setup({
    candidates: { 'multi:armhf': { version: '2.0' } },
    packages: [
      ['multi', 'arm64', ok, '1.0'],
      ['multi', 'armhf', ok, '1.0'],
    ],
    simulations: {
      'install multi:armhf': demo(
        'Inst multi [1.0] (2.0 Lab:lab [arm64]) [multi:arm64 on multi:armhf] [multi:armhf ]\nInst multi:armhf [1.0] (2.0 Lab:lab [armhf])',
        '2 upgraded, 0 newly installed, 0 to remove',
      ),
    },
  });
  const reply = await plan({ base: ['multi:armhf'] });
  expect(reply).toMatchObject({ reason: 'Apt would upgrade multi:arm64, which no group selects.' });
  expect(step(reply, 'multi:armhf')).toMatchObject({ action: 'upgrade' });
  const reviewed = 'steps' in reply ? reply.steps! : [];
  expect(
    await change(
      { base: { packages: ['multi:armhf'] } },
      { handBack: false, managed: {}, reviewed },
    ),
  ).toMatchObject({ kind: 'blocked' });
});

test('installed packages with broken dependencies block even a converged list, and nothing requested is blamed', async () => {
  const world: Partial<World> = {
    candidates: { 'app:arm64': { version: '1.0' }, 'new:arm64': { version: '1.0' } },
    packages: [['app', 'arm64', ok, '1.0']],
  };
  const broken = setup(world);
  broken.broken.add('--simulate');
  const healthy = setup(world);
  const blocked = {
    kind: 'blocked',
    reason:
      'Apt cannot simulate any change. Installed packages may have unmet dependencies. Run "apt-get --simulate install" on the Node to see why.',
  };
  expect(await broken.plan({ base: ['app'] }, { 'app:arm64': record })).toStrictEqual(blocked);
  expect(await broken.plan({ base: ['new'] })).toStrictEqual(blocked);
  expect(await healthy.plan({ base: ['app', 'new'] })).toStrictEqual({
    kind: 'blocked',
    reason:
      'Apt cannot satisfy the dependencies of new:arm64. Simulate the change on the Node to see why.',
  });
});

const lost = (name: string, action: string, version?: string | null, architecture = 'arm64') => ({
  action,
  before: null,
  key: `${name}:arm64`,
  ...(version === undefined ? {} : { proposed: version && { architecture, version } }),
  reason: 'approved',
});
test('after a lost result only a package that is exactly as proposed counts as done', async () => {
  const { change } = setup({
    candidates: { 'app:arm64': { version: '2.0' }, 'tool:arm64': { version: '2.0' } },
    packages: [
      ['app', 'arm64', ok, '2.0'],
      ['data', 'all', ok, '2.0'],
      ['half', 'arm64', 'install ok half-configured', '2.0'],
      ['lib', 'arm64', ok, '2.0'],
      ['older', 'arm64', ok, '1.0'],
      ['purged', 'arm64', 'deinstall ok config-files', '1.0'],
      ['stays', 'arm64', ok, '1.0'],
    ],
  });
  const base = { packages: ['app', 'data', 'half', 'older', 'taken'] };
  const reply = await change(
    { base },
    {
      handBack: false,
      lost: [
        lost('app', 'upgrade', '2.0'),
        lost('data', 'install', '2.0', 'all'),
        lost('half', 'install', '2.0'),
        lost('lib', 'install', '2.0'),
        lost('older', 'upgrade', '2.0'),
        lost('purged', 'uninstall', null),
        lost('gone', 'uninstall', null),
        lost('stays', 'uninstall', null),
        lost('taken', 'adopt'),
      ],
      managed: { 'app:arm64': record, 'gone:arm64': record, 'purged:arm64': record },
    },
  );
  expect(reply).toMatchObject({ exact: true, kind: 'blocked' });
  const confirmed = 'confirmed' in reply ? reply.confirmed : undefined;
  expect(confirmed?.map(({ key, state }) => [key, state])).toEqual([
    ['app:arm64', { adopted: false, sources: ['base'], version: '2.0' }],
    ['data:arm64', { adopted: true, sources: ['base'], version: '2.0' }],
    ['lib:arm64', null],
    ['purged:arm64', null],
    ['gone:arm64', null],
  ]);
});

// What apt 3.0.4 and 3.2.2 pass to a hook with `Version "3"`, after their configuration.
const listed = (...lines: string[]) =>
  ['VERSION 3', 'APT::Architecture=arm64', '', ...lines, ''].join('\n');
const unpack = (name: string, from: string, to: string, arch = 'arm64') =>
  `${name} ${from} ${from === '-' ? '-' : arch} none < ${to} ${arch} none /a/${name}_${to}_${arch}.deb`;
const configure = (name: string, from: string, to: string, arch = 'arm64') =>
  `${name} ${from} ${from === '-' ? '-' : arch} none < ${to} ${arch} none **CONFIGURE**`;
const both = (name: string, from: string, to: string, arch?: string) => [
  unpack(name, from, to, arch),
  configure(name, from, to, arch),
];
const reviewedList = [
  ...both('lib', '-', '1.0', 'all'),
  ...both('app', '-', '1.0'),
  ...both('tool', '1.0', '2.0'),
];

const ran = (run: Partial<AptRun> = {}): AptRun => ({
  asked: true,
  late: false,
  messages: '',
  ...run,
});

/** A reviewed install of `app`, which needs the new `lib`, and an upgrade of `tool`. */
function transactionWorld({ archives, paths }: Partial<World> = {}) {
  const packages: World['packages'] = [
    ['base', 'arm64', ok, '1.0'],
    ['tool', 'arm64', ok, '1.0'],
  ];
  const world = {
    archives: archives ?? {},
    candidates: { 'app:arm64': { version: '1.0' }, 'tool:arm64': { version: '2.0' } },
    packages,
    paths: paths ?? {},
    simulations: {
      'install app:arm64': demo(
        'Inst lib (1.0 Lab:lab [all])\nInst app (1.0 Lab:lab [arm64])',
        '0 upgraded, 2 newly installed, 0 to remove',
      ),
      'install app:arm64 tool:arm64': demo(
        `Inst lib (1.0 Lab:lab [all])
Inst app (1.0 Lab:lab [arm64])
Inst tool [1.0] (2.0 Lab:lab [arm64])
Conf lib (1.0 Lab:lab [all])
Conf app (1.0 Lab:lab [arm64])
Conf tool (2.0 Lab:lab [arm64])`,
        '1 upgraded, 2 newly installed, 0 to remove',
      ),
    } as Record<string, string>,
  };
  const w = setup(world);
  /** A candidate, or the solution of a request, is gone. */
  const withdraw = (key: string) => {
    Reflect.deleteProperty(world.candidates, key);
    Reflect.deleteProperty(world.simulations, key);
  };
  /** Replace the dpkg line of a package, or remove it. */
  const dpkg = (name: string, status?: string, version?: string, arch = 'arm64') => {
    const index = packages.findIndex(([known]) => known === name);
    packages.splice(index === -1 ? packages.length : index, index === -1 ? 0 : 1);
    if (status) {
      packages.push(version ? [name, arch, status, version] : [name, arch, status]);
    }
  };
  const offer = (key: string, version: string) =>
    Object.assign(world.candidates, { [key]: { version } });
  const simulate = (request: string, body: string, counts: string) => {
    world.simulations[request] = demo(body, counts);
  };
  const groups = { base: { packages: ['app', 'tool'] } };
  const apply = async (time = { startWithin: 60_000 }) => {
    const planned = await w.change(groups, { handBack: false, managed: {} });
    expect(planned).toMatchObject({ kind: 'planned' });
    const reviewed = 'steps' in planned ? planned.steps! : [];
    return w.change(groups, { handBack: false, managed: {}, reviewed }, time);
  };
  const finish = () => {
    dpkg('lib', ok, '1.0', 'all');
    dpkg('app', ok, '1.0');
    dpkg('tool', ok, '2.0');
  };
  return { ...w, apply, dpkg, finish, offer, packages, simulate, withdraw };
}

test('apt gets the reviewed versions by name, and each package has its own result', async () => {
  const w = transactionWorld();
  let asked: unknown;
  w.apt.run = async (operands, { check }) => {
    asked = operands;
    expect(await check(listed(...reviewedList))).toBe(true);
    w.finish();
    return ran();
  };
  const reply = await w.apply();
  // The dependency is left to apt and to the check.
  expect(asked).toEqual(['app:arm64=1.0', 'tool:arm64=2.0']);
  const sources = ['base'];
  expect(reply).toMatchObject({
    kind: 'applied',
    results: [
      {
        after: { status: 'installed', version: '1.0' },
        key: 'app:arm64',
        outcome: 'verified',
        state: { adopted: false, sources, version: '1.0' },
      },
      {
        key: 'tool:arm64',
        outcome: 'verified',
        state: { adopted: true, sources, version: '2.0' },
      },
      {
        after: { architecture: 'all', version: '1.0' },
        key: 'lib:arm64',
        outcome: 'verified',
        state: null,
      },
    ],
  });
});

test.each<[string, string[], string]>([
  [
    'removes another package',
    [...reviewedList, 'base 1.0 arm64 none > - - none **REMOVE**'],
    'remove base:arm64',
  ],
  [
    'upgrades an undeclared package',
    [...reviewedList, ...both('base', '1.0', '2.0')],
    'change base:arm64 from 1.0 to 2.0',
  ],
  [
    'installs a replacement',
    [...reviewedList, ...both('other', '-', '1.0')],
    'install other:arm64 1.0',
  ],
  [
    'installs a package of a foreign architecture',
    [...reviewedList, ...both('lib', '-', '1.0', 'armhf')],
    'install lib:armhf 1.0',
  ],
  [
    'chooses another version of a dependency',
    [...both('lib', '-', '2.0', 'all'), ...reviewedList.slice(2)],
    'install lib:arm64 2.0',
  ],
  [
    'chooses another architecture of a dependency',
    [...both('lib', '-', '1.0'), ...reviewedList.slice(2)],
    'install lib:arm64 1.0',
  ],
  [
    'starts from another version',
    [...reviewedList.slice(0, 4), ...both('tool', '9.0', '2.0')],
    'change tool:arm64 from 9.0 to 2.0',
  ],
  ['leaves out a reviewed package', reviewedList.slice(2), 'leave lib:arm64 as it is'],
  [
    'finishes work of another package',
    [...reviewedList, 'base 1.0 arm64 none = 1.0 arm64 none **CONFIGURE**'],
    'finish base:arm64',
  ],
])('a transaction that %s is refused under the lock', async (_case, lines, what) => {
  const w = transactionWorld();
  w.apt.run = async (_operands, { check }) => {
    expect(await check(listed(...lines))).toBe(false);
    return ran({ messages: 'E: Failure running script' });
  };
  expect(await w.apply()).toEqual({
    kind: 'stale',
    reason: expect.stringContaining(what),
  });
});

test.each<[string, (w: ReturnType<typeof transactionWorld>) => void, string]>([
  ['a hold', (w) => w.dpkg('tool', 'hold ok installed', '1.0'), 'tool:arm64'],
  ['another version', (w) => w.dpkg('tool', ok, '2.0'), 'tool:arm64'],
  ['an installed dependency', (w) => w.dpkg('lib', ok, '1.0', 'all'), 'lib:arm64'],
  [
    'a package that waits for a trigger',
    (w) => w.dpkg('base', 'install ok triggers-pending', '1.0'),
    'base:arm64 (triggers-pending)',
  ],
  ['an unreadable database', (w) => w.broken.add('dpkg-query'), 'dpkg package database'],
])(
  '%s that appears before the lock is refused, although the list of apt agrees',
  async (_case, change, what) => {
    const w = transactionWorld();
    w.apt.run = async (_operands, { check }) => {
      change(w);
      expect(await check(listed(...reviewedList))).toBe(false);
      return ran();
    };
    expect(await w.apply()).toEqual({ kind: 'stale', reason: expect.stringContaining(what) });
  },
);

test.each([
  ['nothing', ''],
  ['an older form', `VERSION 2\n\n${reviewedList.join('\n')}\n`],
  ['a line that nobody knows', listed(...reviewedList, 'base something else')],
  ['a list that ends early', 'VERSION 3\nAPT::Architecture=arm64'],
])('a list with %s is refused', async (_case, text) => {
  const w = transactionWorld();
  w.apt.run = async (_operands, { check }) => {
    expect(await check(text)).toBe(false);
    return ran();
  };
  expect(await w.apply()).toMatchObject({ kind: 'stale' });
});

test('a failure in the middle is reported for its own package, with what dpkg left', async () => {
  const w = transactionWorld();
  w.apt.run = async (_operands, { check }) => {
    expect(await check(listed(...reviewedList))).toBe(true);
    w.finish();
    w.dpkg('app', 'install ok half-configured', '1.0');
    w.dpkg('tool', ok, '1.0');
    return ran({ messages: 'E: Sub-process /usr/bin/dpkg returned an error code (1)' });
  };
  expect(await w.apply()).toMatchObject({
    kind: 'applied',
    results: [
      { key: 'app:arm64', outcome: 'failed', reason: expect.stringContaining('half-configured') },
      { key: 'tool:arm64', outcome: 'failed', reason: expect.stringContaining('did not change') },
      { key: 'lib:arm64', outcome: 'verified' },
    ],
  });
});

test('nothing is claimed when the database cannot be read after the change', async () => {
  const w = transactionWorld();
  w.apt.run = async (_operands, { check }) => {
    await check(listed(...reviewedList));
    w.broken.add('dpkg-query');
    return ran();
  };
  const uncertain = { outcome: 'uncertain' };
  expect(await w.apply()).toMatchObject({
    kind: 'applied',
    results: [uncertain, uncertain, uncertain],
  });
});

test.each<[string, Partial<AptRun>, string]>([
  [
    'a lock that another tool holds',
    {
      messages: `E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 7 (apt-get)
E: Unable to acquire the dpkg frontend lock (/var/lib/dpkg/lock-frontend), is another process using it?`,
    },
    'Another package tool',
  ],
  [
    'an interrupted dpkg',
    {
      messages:
        "E: dpkg was interrupted, you must manually run 'sudo dpkg --configure -a' to correct the problem.",
    },
    'interrupted',
  ],
  ['a failed download', { messages: 'E: Failed to fetch https://user:pw@example.com/a' }, 'start'],
  ['a site that only simulates', {}, 'start'],
  ['an end of the time', { late: true }, 'time'],
])('%s before the check refuses the change without a new review', async (_case, run, reason) => {
  const w = transactionWorld();
  w.apt.run = async () => ran({ asked: false, ...run });
  const reply = await w.apply();
  expect(reply).toEqual({ kind: 'blocked', reason: expect.stringContaining(reason) });
  // The output of apt can name private sources.
  expect(JSON.stringify(reply)).not.toContain('example.com');
});

test.each<[string, (w: ReturnType<typeof transactionWorld>) => void, string]>([
  ['a new hold', (w) => w.dpkg('tool', 'hold ok installed', '1.0'), 'the review: tool:arm64.'],
  ['a version that is gone', (w) => w.withdraw('tool:arm64'), 'candidates changed'],
  [
    'dependencies that cannot be met',
    (w) => w.withdraw('install app:arm64 tool:arm64'),
    'cannot satisfy the dependencies',
  ],
  ['a change that another tool made first', (w) => w.finish(), 'the review: app:arm64, tool:arm64'],
])('%s that apt itself met before the check needs a new review', async (_case, change, reason) => {
  const w = transactionWorld();
  w.apt.run = async () => {
    change(w);
    return ran({ asked: false, messages: 'E: Whatever apt says.' });
  };
  expect(await w.apply()).toEqual({ kind: 'stale', reason: expect.stringContaining(reason) });
});

test('no transaction is allowed once the time to start it is over', async () => {
  const w = transactionWorld();
  w.apt.run = async (_operands, { check }) => {
    await Bun.sleep(80);
    expect(await check(listed(...reviewedList))).toBe(false);
    return ran();
  };
  expect(await w.apply({ startWithin: 60 })).toEqual({
    kind: 'blocked',
    reason: expect.stringContaining('time'),
  });
});

test('a lock that is free again within the wait does not stop the change', async () => {
  const w = transactionWorld();
  let tries = 0;
  w.apt.run = async (_operands, { check }) => {
    tries += 1;
    if (tries < 3) {
      const messages =
        'E: Could not get lock /var/cache/apt/archives/lock. It is held by process 7';
      return ran({ asked: false, messages });
    }
    await check(listed(...reviewedList));
    w.finish();
    return ran();
  };
  expect(await w.apply()).toMatchObject({ results: [{ outcome: 'verified' }, {}, {}] });
  expect(tries).toBe(3);
});

test('apt queues for the lock of dpkg itself, so a lock that stays held is tried once', async () => {
  const w = transactionWorld();
  let tries = 0;
  w.apt.run = async () => {
    tries += 1;
    // As long as the whole wait, which is what apt does with its own limit.
    await Bun.sleep(60);
    return ran({ asked: false, messages: 'E: Could not get lock /var/lib/dpkg/lock-frontend.' });
  };
  expect(await w.apply()).toMatchObject({ kind: 'blocked' });
  expect(tries).toBe(1);
});

const usr = ['/usr', '/usr/share'];
const appFile = '/a/app_1.0_arm64.deb';
const taken = [...usr, '/usr/share/base-arm64'];
test.each<[string, Partial<World>]>([
  ['an archive has all its paths', { archives: { [appFile]: [...taken, '/usr/share/app'] } }],
  [
    'two archives have its paths together',
    {
      archives: {
        '/a/lib_1.0_all.deb': [...usr, '/usr/share/lib', '/usr/share/base-more'],
        [appFile]: [...taken, '/usr/share/app'],
      },
      paths: { base: [...taken, '/usr/share/base-more'] },
    },
  ],
  [
    'an upgrade takes its paths over',
    { archives: { '/a/tool_2.0_arm64.deb': [...taken, '/usr/share/tool-arm64'] } },
  ],
  [
    'its last folder also belongs to an installed package',
    {
      archives: { [appFile]: [...taken, '/usr/share/app'] },
      paths: {
        base: [...taken, '/usr/share/common'],
        tool: [...usr, '/usr/share/tool-arm64', '/usr/share/common'],
      },
    },
  ],
  ['it had only shared folders already', { paths: { base: usr } }],
])('a package that dpkg could remove stops the change when %s', async (_case, world) => {
  const w = transactionWorld(world);
  w.apt.run = async (_operands, { check }) => {
    expect(await check(listed(...reviewedList))).toBe(false);
    return ran();
  };
  expect(await w.apply()).toEqual({
    kind: 'blocked',
    reason: expect.stringMatching(/dpkg could remove base:arm64/u),
  });
});

test.each<[string, Partial<World>]>([
  [
    'one file is left',
    {
      archives: { [appFile]: [...taken, '/usr/share/app'] },
      paths: { base: [...taken, '/usr/share/base-more'] },
    },
  ],
  ['a package has no path', { paths: { base: [] } }],
])('a transaction goes on when %s', async (_case, world) => {
  const w = transactionWorld(world);
  w.apt.run = async (_operands, { check }) => {
    expect(await check(listed(...reviewedList))).toBe(true);
    w.finish();
    return ran();
  };
  expect(await w.apply()).toMatchObject({ results: [{ outcome: 'verified' }, {}, {}] });
});

test('two architectures of one library do not count as owners of the paths of each other', async () => {
  const both_ = [...usr, '/usr/share/twin'];
  const w = transactionWorld({ paths: { twin: both_ } });
  w.dpkg('twin', ok, '1.0');
  w.packages.push(['twin', 'armhf', ok, '1.0']);
  w.apt.run = async (_operands, { check }) => {
    expect(await check(listed(...reviewedList))).toBe(true);
    w.finish();
    return ran();
  };
  expect(await w.apply()).toMatchObject({ kind: 'applied' });
});

test('paths that cannot be read stop the change', async () => {
  const w = transactionWorld();
  w.apt.run = async (_operands, { check }) => {
    w.broken.add('/bin/bash');
    expect(await check(listed(...reviewedList))).toBe(false);
    return ran();
  };
  expect(await w.apply()).toEqual({
    kind: 'blocked',
    reason: expect.stringMatching(/paths/u),
  });
});

test.each<[string, (w: ReturnType<typeof transactionWorld>) => void, string]>([
  [
    'a failed trigger',
    (w) => w.dpkg('base', 'install ok half-configured', '1.0'),
    'base:arm64 (half-configured)',
  ],
  ['another version', (w) => w.dpkg('base', ok, '2.0'), 'base:arm64 (2.0)'],
  ['a removal', (w) => w.dpkg('base'), 'base:arm64 (missing)'],
  ['a new package', (w) => w.dpkg('other', ok, '1.0'), 'other:arm64 (1.0)'],
])('%s outside the steps is named beside the results', async (_case, change, what) => {
  const w = transactionWorld();
  w.apt.run = async (_operands, { check }) => {
    await check(listed(...reviewedList));
    w.finish();
    change(w);
    return ran();
  };
  const verified = { outcome: 'verified' };
  expect(await w.apply()).toMatchObject({
    kind: 'applied',
    reason: expect.stringContaining(what),
    results: [verified, verified, verified],
  });
});

test('the time to start counts from the call, also while dpkg is slow to answer', async () => {
  const w = transactionWorld();
  let given = Infinity;
  w.apt.run = async (_operands, { startWithin }) => {
    given = startWithin;
    return ran({ asked: false, late: true });
  };
  w.slow(40);
  await w.apply({ startWithin: 5000 });
  // The planner and the recipe itself have each asked dpkg by then.
  expect(given).toBeLessThan(4925);
});

test.each<[string, (w: ReturnType<typeof transactionWorld>, name: string) => void, string]>([
  ['outside the steps', (w, name) => w.dpkg(name, ok, '2.0'), 'applied'],
  ['that is unfinished', () => {}, 'stale'],
])('a reason with very long names %s is cut and loses no result', async (_case, change, kind) => {
  const w = transactionWorld();
  const names = ['x', 'y', 'z'].map((letter) => letter.repeat(200));
  for (const name of names) {
    w.dpkg(name, ok, '1.0');
  }
  w.apt.run = async (_operands, { check }) => {
    if (kind === 'stale') {
      for (const name of names) {
        w.dpkg(name, 'install ok half-configured', '1.0');
      }
      return ran({ asked: false, messages: 'E: Whatever apt says.' });
    }
    await check(listed(...reviewedList));
    w.finish();
    for (const name of names) {
      change(w, name);
    }
    return ran();
  };
  const reply = await w.apply();
  expect(reply.kind).toBe(kind);
  expect('reason' in reply && reply.reason).toHaveLength(512);
  if (reply.kind === 'applied') {
    expect(reply.results.every((result) => result.outcome === 'verified')).toBe(true);
  }
});

test('the list of an archive counts only when every program that reads it succeeds', async () => {
  const folder = makeScratchDirectory('archive');
  const file = join(folder, 'whole.tar');
  writeFileSync(join(folder, 'one'), '1');
  writeFileSync(join(folder, 'two'), '2');
  await Bun.spawn(['tar', '-cf', file, './one', './two'], { cwd: folder }).exited;
  // A stand-in for dpkg-deb. It can stop between two files, where tar takes the rest for the end.
  const path = join(folder, 'bin');
  mkdirSync(path);
  const program = (text: string) =>
    writeFileSync(join(path, 'dpkg-deb'), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
  const reader: Reader = {
    modified: async () => 1,
    read: async (args) => {
      const child = Bun.spawn(
        // The tar of macOS does not know the option.
        args.map((arg) => arg.replace(' --quoting-style=literal', '')),
        { env: { PATH: `${path}:/usr/bin:/bin` }, stderr: 'ignore' },
      );
      const text = await new Response(child.stdout).text();
      return (await child.exited) === 0 ? text.trimEnd() : undefined;
    },
    release: async () => undefined,
  };
  program('cat "$2"');
  expect(await readArchive(reader, file)).toEqual(['/one', '/two']);
  program('head -c 1024 "$2"; exit 2');
  expect(await readArchive(reader, file)).toBeUndefined();
});

/** A Node with one package to adopt, one record to release and one package to hand back. */
function recordsWorld(world: Partial<World> = {}) {
  const w = setup({
    candidates: { 'kept:arm64': { version: '1.0' }, 'shared:arm64': { version: '2.0' } },
    packages: [
      ['kept', 'arm64', ok, '1.0'],
      ['left', 'arm64', 'hold ok installed', '1.0'],
      ['shared', 'all', ok, '2.0'],
      ['stale', 'arm64', 'deinstall ok config-files', '1.0'],
    ],
    ...world,
  });
  /** Review what the recipe proposes, and apply it. */
  const apply = async (
    selected: Record<string, string[]>,
    managed: Record<string, typeof record>,
    handBack = false,
  ) => {
    const groups = Object.fromEntries(
      Object.entries(selected).map(([name, packages]) => [name, { packages }]),
    );
    const planned = await w.change(groups, { handBack, managed });
    expect(planned).toMatchObject({ kind: 'planned' });
    const reviewed = 'steps' in planned ? planned.steps! : [];
    return w.change(groups, { handBack, managed, reviewed }, { startWithin: 60_000 });
  };
  return { ...w, apply };
}

test('an adoption records the installed package for every group and starts no transaction', async () => {
  const w = recordsWorld();
  const groups = { base: ['kept', 'shared'], more: ['shared'] };
  const reply = await w.apply(groups, {});
  expect(reply).toMatchObject({
    kind: 'applied',
    results: [
      {
        after: { status: 'installed', version: '1.0' },
        key: 'kept:arm64',
        outcome: 'verified',
        state: { adopted: true, sources: ['base'], version: '1.0' },
      },
      {
        after: { architecture: 'all', version: '2.0' },
        key: 'shared:arm64',
        outcome: 'verified',
        state: { adopted: true, sources: ['base', 'more'], version: '2.0' },
      },
    ],
  });
  const results = 'results' in reply ? reply.results : [];
  const managed = Object.fromEntries(
    results.flatMap((result) => ('state' in result ? [[result.key, result.state]] : [])),
  );
  const again = await w.plan(groups, managed);
  expect(again).toMatchObject({ kind: 'planned', steps: [{ action: null }, { action: null }] });
});

test('steps that change only records carry no mark, so they need no root', async () => {
  const w = recordsWorld();
  const adoption = await w.plan({ base: ['kept'] }, { 'stale:arm64': record });
  const handBack = await w.plan({}, { 'left:arm64': record, 'stale:arm64': record }, true);
  for (const [reply, actions] of [
    [adoption, ['adopt', 'release']],
    [handBack, ['hand-back', 'release']],
  ] as const) {
    const steps = 'steps' in reply ? reply.steps! : [];
    expect(steps.map(({ action }) => action)).toEqual(actions);
    expect(steps.filter((item) => item.privileged || 'proposed' in item)).toEqual([]);
  }
});

test('a handback releases every record and leaves the package, also a held one', async () => {
  const w = recordsWorld();
  const managed = { 'kept:arm64': record, 'left:arm64': record, 'stale:arm64': record };
  expect(await w.apply({ base: ['kept'] }, managed, true)).toMatchObject({
    kind: 'applied',
    results: [
      { after: { status: 'installed' }, key: 'left:arm64', outcome: 'verified', state: null },
      { after: { status: 'config-files' }, key: 'stale:arm64', outcome: 'verified', state: null },
    ],
  });
});

test('a handback works while dpkg has unfinished work and apt cannot answer', async () => {
  const w = recordsWorld({
    packages: [
      ['half', 'arm64', 'install ok half-configured', '1.0'],
      ['left', 'arm64', ok, '1.0'],
    ],
  });
  w.broken.add('apt-get').add('apt-cache');
  const managed = { 'half:arm64': record, 'left:arm64': record };
  expect(await w.apply({}, managed, true)).toMatchObject({
    results: [
      { key: 'half:arm64', outcome: 'verified', state: null },
      { key: 'left:arm64', outcome: 'verified', state: null },
    ],
  });
});

test('a malformed group stops a withdrawal and a handback, and names no private input', async () => {
  const w = recordsWorld();
  const managed = { 'left:arm64': record };
  for (const handBack of [false, true]) {
    // eslint-disable-next-line no-await-in-loop
    const reply = await w.change(
      {},
      { handBack, managed, otherGroups: { other: { packages: ['Not A Name'] } } },
    );
    expect(reply).toMatchObject({ kind: 'invalid' });
    expect(JSON.stringify(reply)).not.toContain('Not A Name');
  }
});

/** The same transaction, with a package to adopt and a record to release beside it. */
function mixedWorld() {
  const w = transactionWorld();
  w.dpkg('kept', ok, '1.0');
  w.dpkg('stale', 'deinstall ok config-files', '1.0');
  w.offer('kept:arm64', '1.0');
  const groups = { base: { packages: ['app', 'kept', 'tool'] } };
  const managed = { 'stale:arm64': record };
  const apply = async () => {
    const planned = await w.change(groups, { handBack: false, managed });
    expect(planned).toMatchObject({ kind: 'planned' });
    const reviewed = 'steps' in planned ? planned.steps! : [];
    return w.change(groups, { handBack: false, managed, reviewed }, { startWithin: 60_000 });
  };
  return { ...w, apply };
}

test('one apply adopts and releases beside a transaction that names neither package', async () => {
  const w = mixedWorld();
  let asked: unknown;
  w.apt.run = async (operands, { check }) => {
    asked = operands;
    expect(await check(listed(...reviewedList))).toBe(true);
    w.finish();
    return ran();
  };
  const reply = await w.apply();
  expect(asked).toEqual(['app:arm64=1.0', 'tool:arm64=2.0']);
  expect(reply).not.toHaveProperty('reason');
  expect(reply).toMatchObject({
    results: [
      { key: 'app:arm64', outcome: 'verified', state: { adopted: false } },
      {
        key: 'kept:arm64',
        outcome: 'verified',
        state: { adopted: true, sources: ['base'], version: '1.0' },
      },
      { key: 'tool:arm64', outcome: 'verified', state: { adopted: true } },
      { key: 'stale:arm64', outcome: 'verified', state: null },
      { key: 'lib:arm64', outcome: 'verified', state: null },
    ],
  });
});

test.each<[string, string[], string]>([
  [
    'would upgrade the package to adopt',
    [...reviewedList, ...both('kept', '1.0', '2.0')],
    'change kept:arm64 from 1.0 to 2.0',
  ],
  [
    'would remove the package to adopt',
    [...reviewedList, 'kept 1.0 arm64 none > - - none **REMOVE**'],
    'remove kept:arm64',
  ],
  [
    'would install the package to release',
    [...reviewedList, ...both('stale', '-', '1.0')],
    'install stale:arm64 1.0',
  ],
])('a transaction that %s is refused, and no record changes', async (_case, lines, what) => {
  const w = mixedWorld();
  w.apt.run = async (_operands, { check }) => {
    expect(await check(listed(...lines))).toBe(false);
    return ran();
  };
  expect(await w.apply()).toEqual({ kind: 'stale', reason: expect.stringContaining(what) });
});

test('a package to adopt that changed before the lock stops the whole apply', async () => {
  const w = mixedWorld();
  w.apt.run = async (_operands, { check }) => {
    w.dpkg('kept', ok, '2.0');
    expect(await check(listed(...reviewedList))).toBe(false);
    return ran();
  };
  expect(await w.apply()).toEqual({
    kind: 'stale',
    reason: 'Changed on the Node since the review: kept:arm64.',
  });
});

test('a transaction that apt refuses after the check adopts and releases nothing', async () => {
  const w = mixedWorld();
  w.apt.run = async (_operands, { check }) => {
    expect(await check(listed(...reviewedList))).toBe(true);
    // A hook of the Node that runs after the check fails, so apt ends without dpkg.
    return ran({ messages: 'E: Failure running script /usr/bin/hook' });
  };
  const unchanged = { outcome: 'failed', reason: 'Apt did not change this package.' };
  const kept = { outcome: 'failed', reason: expect.stringContaining('This record stays') };
  expect(await w.apply()).toMatchObject({
    kind: 'applied',
    results: [
      { key: 'app:arm64', ...unchanged },
      { key: 'kept:arm64', ...kept },
      { key: 'tool:arm64', ...unchanged },
      { key: 'stale:arm64', ...kept },
      { key: 'lib:arm64', ...unchanged },
    ],
  });
});

test('a package that the transaction left broken is not adopted', async () => {
  const w = mixedWorld();
  w.apt.run = async (_operands, { check }) => {
    await check(listed(...reviewedList));
    w.finish();
    w.dpkg('kept', 'install ok half-configured', '1.0');
    return ran();
  };
  expect(await w.apply()).toMatchObject({
    kind: 'applied',
    results: [
      { outcome: 'verified' },
      { key: 'kept:arm64', outcome: 'failed', reason: expect.stringContaining('half-configured') },
      { outcome: 'verified' },
      { outcome: 'verified' },
      { outcome: 'verified' },
    ],
  });
});

/** The same transaction, with a managed package that lost its last selection. */
function removalWorld(world: Partial<World> = {}) {
  const w = transactionWorld(world);
  w.dpkg('gone', ok, '1.0');
  const removal = 'Remv gone [1.0]';
  w.simulate('install gone:arm64-', removal, '0 upgraded, 0 newly installed, 1 to remove');
  w.simulate(
    'install app:arm64 tool:arm64 gone:arm64-',
    `${removal}
Inst lib (1.0 Lab:lab [all])
Inst app (1.0 Lab:lab [arm64])
Inst tool [1.0] (2.0 Lab:lab [arm64])`,
    '1 upgraded, 2 newly installed, 1 to remove',
  );
  const managed = { 'gone:arm64': { ...record, adopted: true } };
  const apply = async (packages = ['app', 'tool']) => {
    const groups = { base: { packages } };
    const planned = await w.change(groups, { handBack: false, managed });
    expect(planned).toMatchObject({ kind: 'planned' });
    const reviewed = 'steps' in planned ? planned.steps! : [];
    return w.change(groups, { handBack: false, managed, reviewed }, { startWithin: 60_000 });
  };
  return { ...w, apply };
}
const removed = (name: string) => `${name} 1.0 arm64 none > - - none **REMOVE**`;

test('one transaction uninstalls beside an install, and a removal that keeps configuration counts', async () => {
  const w = removalWorld();
  let asked: unknown;
  w.apt.run = async (operands, { check }) => {
    asked = operands;
    expect(await check(listed(removed('gone'), ...reviewedList))).toBe(true);
    w.finish();
    w.dpkg('gone', 'deinstall ok config-files', '1.0');
    return ran();
  };
  const reply = await w.apply();
  expect(asked).toEqual(['app:arm64=1.0', 'tool:arm64=2.0', 'gone:arm64-']);
  expect(reply).toMatchObject({
    results: [
      { key: 'app:arm64', outcome: 'verified' },
      { key: 'tool:arm64', outcome: 'verified' },
      {
        after: { status: 'config-files' },
        key: 'gone:arm64',
        outcome: 'verified',
        state: null,
      },
      { key: 'lib:arm64', outcome: 'verified' },
    ],
  });
});

test('an uninstall alone reads no paths, because dpkg removes nothing by itself then', async () => {
  // The base has no path of its own, so any unpacked archive could make dpkg remove it.
  const w = removalWorld({ paths: { base: ['/usr', '/usr/share'] } });
  w.apt.run = async (_operands, { check }) => {
    expect(await check(listed(removed('gone')))).toBe(true);
    w.dpkg('gone');
    return ran();
  };
  expect(await w.apply([])).toMatchObject({
    results: [{ after: { status: 'missing' }, outcome: 'verified', state: null }],
  });
  expect(w.calls.flat().filter((arg) => arg.includes('db-fsys'))).toEqual([]);
});

test.each<[string, string[], string]>([
  ['would also remove another package', [removed('gone'), removed('base')], 'remove base:arm64'],
  ['would keep the package', [...both('lib', '-', '1.0', 'all')], 'leave gone:arm64 as it is'],
  [
    'would upgrade the package instead',
    [...both('gone', '1.0', '2.0')],
    'change gone:arm64 from 1.0 to 2.0',
  ],
  [
    'would remove another version',
    ['gone 2.0 arm64 none > - - none **REMOVE**'],
    'remove gone:arm64',
  ],
])('an uninstall that %s is refused under the lock', async (_case, lines, what) => {
  const w = removalWorld();
  w.apt.run = async (_operands, { check }) => {
    expect(await check(listed(...lines))).toBe(false);
    return ran();
  };
  expect(await w.apply([])).toEqual({ kind: 'stale', reason: expect.stringContaining(what) });
});

test.each<[string, string, string]>([
  ['did not start', ok, 'Apt did not change this package.'],
  ['stopped halfway', 'deinstall reinstreq half-installed', 'dpkg left this package'],
])('an uninstall that %s fails and keeps its record', async (_case, status, reason) => {
  const w = removalWorld();
  w.apt.run = async (_operands, { check }) => {
    expect(await check(listed(removed('gone')))).toBe(true);
    w.dpkg('gone', status, '1.0');
    return ran({ messages: 'E: Sub-process /usr/bin/dpkg returned an error code (1)' });
  };
  expect(await w.apply([])).toMatchObject({
    results: [{ key: 'gone:arm64', outcome: 'failed', reason: expect.stringContaining(reason) }],
  });
});
