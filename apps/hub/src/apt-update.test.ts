import type { Item, TaskReply } from '@handspike/api/tasks.js';
import { expect, test } from 'vite-plus/test';
import { z } from 'zod';

import { both, demo, listed, ok, ran, setup } from './apt.fixture.js';
import type { World } from './apt.fixture.js';

const up = (name: string, from = '1.0', to = '2.0') =>
  `Inst ${name} [${from}] (${to} Lab:lab [arm64])`;
const upgraded = (...names: string[]) =>
  demo(
    names.map((name) => up(name)).join('\n'),
    `${names.length} upgraded, 0 newly installed, 0 to remove`,
  );
const managed = (...names: string[]) =>
  Object.fromEntries(
    names.map((name) => [`${name}:arm64`, { adopted: false, sources: ['base'], version: '1.0' }]),
  );
const newer = (...names: string[]) =>
  Object.fromEntries(names.map((name) => [`${name}:arm64`, { version: '2.0' }]));
const installed = (...names: string[]): World['packages'] =>
  names.map((name) => [name, 'arm64', ok, '1.0']);

/** `app` and `tool` are managed. An upgrade of `app` also moves `libapp`, built from its source. */
function world(more: Partial<World> = {}) {
  const packages = more.packages ?? installed('app', 'libapp', 'tool', 'other');
  const tables = {
    candidates: newer('app', 'libapp', 'tool', 'other'),
    sources: { app: 'app-src', libapp: 'app-src' },
    ...more,
    packages,
    simulations: {
      'install app:arm64': upgraded('libapp', 'app'),
      'install tool:arm64': upgraded('tool'),
      ...more.simulations,
    },
  };
  const w = setup(tables);
  /** Replace the dpkg line of a package. */
  const dpkg = (name: string, status: string, version: string) => {
    const index = packages.findIndex(([known]) => known === name);
    packages.splice(index === -1 ? packages.length : index, 1, [name, 'arm64', status, version]);
  };
  return { ...w, dpkg, packages, tables };
}
type Asked = Parameters<ReturnType<typeof world>['update']>[0];
const base = { groups: { base: ['app', 'tool'] }, managed: managed('app', 'tool') };
const itemsOf = (reply: TaskReply) => ('items' in reply ? reply.items : []);
const itemOf = (reply: TaskReply, key: string) => itemsOf(reply).find((i) => i.key === key)!;

test('each managed package gets an item of its own, which lists what else apt would upgrade', async () => {
  const w = world();
  const reply = await w.update(base);
  const before = { architecture: 'arm64', held: false, status: 'installed', version: '1.0' };
  expect(reply).toStrictEqual({
    items: [
      {
        action: 'upgrade',
        before,
        key: 'app:arm64',
        privileged: true,
        proposed: {
          also: { 'libapp:arm64': { architecture: 'arm64', version: '2.0' } },
          architecture: 'arm64',
          version: '2.0',
        },
        reason: 'Apt offers 2.0. It also upgrades libapp:arm64 (unmanaged).',
      },
      {
        action: 'upgrade',
        before,
        key: 'tool:arm64',
        privileged: true,
        proposed: { also: {}, architecture: 'arm64', version: '2.0' },
        reason: 'Apt offers 2.0.',
      },
    ],
    kind: 'items',
  });
  // Nothing refreshes the lists or changes a package, also outside a preview.
  for (const [program, ...args] of w.calls.filter(([name]) => name === 'apt-get')) {
    expect(program).toBe('apt-get');
    expect(args.includes('--simulate') || args.includes('indextargets')).toBe(true);
  }
});

test('a schedule plans and upgrades like a request, but only where it names the Node', async () => {
  const w = world();
  // An older SDK or Hub says nothing about names, which must not count as one.
  expect(await w.update({ ...base, schedule: 'nightly' })).toMatchObject({
    kind: 'blocked',
    reason: expect.stringContaining('does not name this Node'),
  });
  expect(w.calls).toEqual([]);
  const named = { schedule: 'nightly', scheduleNamesNode: true } as const;
  expect(await w.update({ ...base, ...named })).toStrictEqual(await w.update(base));
  w.apt.run = async (_operands, { check }) => {
    expect(await check(listed(...both('tool', '1.0', '2.0')))).toBe(true);
    w.dpkg('tool', ok, '2.0');
    return ran();
  };
  expect(await act(w, 'tool:arm64', (item) => item, named)).toMatchObject({
    after: { upgradeCommandRan: true, version: '2.0' },
    outcome: 'verified',
  });
});

test('packages and groups narrow the run, and an unknown group stops it', async () => {
  const w = world();
  const groups = { base: ['app'], more: ['tool'] };
  const keys = async (input: { groups?: string[]; packages?: string[] }) =>
    itemsOf(await w.update({ ...base, groups, input })).map((i) => i.key);
  expect(await keys({ packages: ['tool'] })).toEqual(['tool:arm64']);
  expect(await keys({ packages: ['tool:arm64', 'tool'] })).toEqual(['tool:arm64']);
  expect(await keys({ groups: ['base'] })).toEqual(['app:arm64']);
  const elsewhere = { otherGroups: { spare: { packages: [] } } };
  expect(await w.update({ ...base, ...elsewhere, input: { groups: ['spare'] } })).toMatchObject({
    items: [],
  });
  expect(await w.update({ ...base, input: { groups: ['bsae'] } })).toMatchObject({
    kind: 'blocked',
    reason: 'Unknown group: bsae.',
  });
  for (const input of [
    { groups: ['base'], packages: ['app'] },
    { packages: ['-o'] },
    { all: true },
  ]) {
    // eslint-disable-next-line no-await-in-loop
    expect(await w.update({ ...base, input })).toMatchObject({ reason: 'Invalid task input.' });
  }
});

const held = (reason: string) => ({ action: null, held: true, reason });
test('a package that is not managed, not selected, missing or current does not run', async () => {
  const w = world({
    candidates: newer('app', 'other', 'dropped', 'current', 'pinned', 'waits'),
    packages: [
      ...installed('app', 'other', 'dropped'),
      ['current', 'arm64', ok, '2.0'],
      ['pinned', 'arm64', 'hold ok installed', '2.0'],
      ['waits', 'arm64', 'hold ok installed', '1.0'],
    ],
  });
  const names = ['gone', 'current', 'pinned', 'waits'];
  const reply = await w.update({
    groups: { base: [...names, 'other'] },
    input: { packages: ['other', 'dropped', ...names] },
    managed: managed('dropped', ...names),
  });
  expect(itemOf(reply, 'other:arm64')).toMatchObject(
    held('Not managed on this Node. Review a plan first.'),
  );
  expect(itemOf(reply, 'dropped:arm64')).toMatchObject(
    held('No group selects it any more. Review a plan.'),
  );
  expect(itemOf(reply, 'gone:arm64')).toMatchObject(
    held('Not installed. Review a plan to restore it.'),
  );
  expect(itemOf(reply, 'waits:arm64')).toMatchObject(held('On hold in dpkg. 2.0 waits.'));
  // The record that matches the Node settles an upgrade whose result was lost.
  for (const key of ['current:arm64', 'pinned:arm64']) {
    expect(itemOf(reply, key)).toMatchObject({
      action: null,
      state: { adopted: false, sources: ['base'], version: '2.0' },
    });
    expect(itemOf(reply, key)).not.toHaveProperty('held');
  }
});

test.each<[string, Partial<World>, string]>([
  [
    'needs new packages, and names every one',
    {
      simulations: {
        'install app:arm64': demo(
          `${['n1', 'n2', 'n3', 'n4', 'n5'].map((n) => `Inst ${n} (1.0 Lab:lab [arm64])`).join('\n')}\n${up('app')}`,
          '1 upgraded, 5 newly installed, 0 to remove',
        ),
      },
    },
    'It needs new packages: n1:arm64 1.0, n2:arm64 1.0, n3:arm64 1.0, n4:arm64 1.0, n5:arm64 1.0. Review them with "handspike plan".',
  ],
  [
    'moves an undeclared package of another source',
    { simulations: { 'install app:arm64': upgraded('other', 'app') } },
    'Apt would upgrade other:arm64, which is not managed.',
  ],
  [
    'removes a package',
    {
      simulations: {
        'install app:arm64': demo(
          `Remv other [1.0]\n${up('app')}`,
          '1 upgraded, 0 newly installed, 1 to remove',
        ),
      },
    },
    'Apt would remove other:arm64, which is not managed.',
  ],
  [
    'moves a package of the same source that is on hold',
    {
      packages: [...installed('app', 'tool'), ['libapp', 'arm64', 'hold ok installed', '1.0']],
    },
    'Apt would upgrade libapp:arm64, which is on hold.',
  ],
  [
    'moves a package that is phased for this machine',
    {
      candidates: { ...newer('app', 'tool'), 'libapp:arm64': { phased: true, version: '2.0' } },
      simulations: {
        upgrade: `The following upgrades have been deferred due to phasing:\n  libapp\n${demo('', '0 upgraded, 0 newly installed, 0 to remove')}`,
      },
    },
    'Released in phases and not offered to this machine yet: libapp:arm64.',
  ],
  [
    // Apt can do that only on a Node that turns off its strict pinning.
    'moves a package to a version that apt does not offer',
    { candidates: { ...newer('app', 'tool'), 'libapp:arm64': { version: '9.0' } } },
    'Apt would take versions that it does not offer: libapp:arm64.',
  ],
  [
    'cannot be satisfied',
    { simulations: { 'install app:arm64': undefined! } },
    'Apt cannot satisfy the dependencies of app:arm64.',
  ],
])('an upgrade that %s is held, and the others run', async (_case, more, reason) => {
  const reply = await world(more).update(base);
  expect(itemOf(reply, 'app:arm64')).toMatchObject({ action: null, held: true });
  expect(itemOf(reply, 'app:arm64').reason).toContain(`The upgrade to 2.0 waits. ${reason}`);
  expect(itemOf(reply, 'tool:arm64')).toMatchObject({ action: 'upgrade' });
});

test('a managed package may move, also with its own library, but not one that lost its selection', async () => {
  const w = world({
    candidates: newer('app', 'tool', 'libtool'),
    packages: installed('app', 'tool', 'libtool'),
    simulations: { 'install app:arm64': upgraded('app', 'tool', 'libtool') },
    sources: { libtool: 'tool' },
  });
  expect(itemOf(await w.update(base), 'app:arm64')).toMatchObject({
    action: 'upgrade',
    reason: 'Apt offers 2.0. It also upgrades libtool:arm64 (unmanaged), tool:arm64.',
  });
  const dropped = { groups: { base: ['app'] }, managed: managed('app', 'tool') };
  expect(itemOf(await w.update(dropped), 'app:arm64')).toMatchObject({
    held: true,
    reason: expect.stringContaining('upgrade tool:arm64, which no group selects'),
  });
  // Declaring a package is not enough. Only a reviewed plan can bring it under management.
  const declared = { groups: { base: ['app', 'tool'] }, managed: managed('app') };
  expect(itemOf(await w.update(declared), 'app:arm64')).toMatchObject({
    held: true,
    reason: expect.stringContaining('upgrade tool:arm64, which is not managed'),
  });
});

test('unfinished work of dpkg and missing indexes stop the run', async () => {
  const broken = world({
    packages: [...installed('app', 'tool'), ['half', 'arm64', 'install ok unpacked', '1.0']],
  });
  expect(await broken.update(base)).toMatchObject({
    kind: 'blocked',
    reason: expect.stringContaining('half:arm64 (unpacked)'),
  });
  const stale = world();
  stale.files.delete('/lists/main');
  expect(await stale.update(base)).toMatchObject({
    kind: 'blocked',
    reason: expect.stringContaining('package indexes are missing'),
  });
});

const appList = [...both('libapp', '1.0', '2.0'), ...both('app', '1.0', '2.0')];
/** Plan the run, then carry out one of its items as root would. */
async function act(
  w: ReturnType<typeof world>,
  key = 'app:arm64',
  edit: (item: Item) => Item = (item) => item,
  more: Partial<Asked> = {},
) {
  const item = edit(itemOf(await w.update(base), key));
  const reply = await w.update({ ...base, item, ...more });
  if (!('result' in reply)) {
    throw new Error(`No result: ${JSON.stringify(reply)}`);
  }
  return reply.result;
}

const is = (version: string) => ({
  architecture: 'arm64',
  held: false,
  status: 'installed',
  version,
});
test('one apt transaction upgrades the package and reports what moved with it', async () => {
  const w = world();
  let asked: string[] = [];
  w.apt.run = async (operands, { check }) => {
    asked = operands;
    expect(await check(listed(...appList))).toBe(true);
    w.dpkg('app', ok, '2.0');
    w.dpkg('libapp', ok, '2.0');
    return ran();
  };
  const result = await act(w);
  // Only the package itself is named, so apt keeps the marks of the others.
  expect(asked).toEqual(['app:arm64=2.0']);
  expect(result).toStrictEqual({
    after: { ...is('2.0'), upgradeCommandRan: true },
    also: [{ after: is('2.0'), before: is('1.0'), key: 'libapp:arm64' }],
    outcome: 'verified',
    state: { adopted: false, sources: ['base'], version: '2.0' },
  });
});

test('the record of another managed package follows, and a broken one is named', async () => {
  const w = world({
    packages: installed('app', 'tool', 'trig'),
    simulations: { 'install app:arm64': upgraded('app', 'tool') },
  });
  w.apt.run = async (_operands, { check }) => {
    expect(await check(listed(...both('app', '1.0', '2.0'), ...both('tool', '1.0', '2.0')))).toBe(
      true,
    );
    w.dpkg('app', ok, '2.0');
    w.dpkg('tool', ok, '2.0');
    w.dpkg('trig', 'install ok half-configured', '1.0');
    return ran();
  };
  const result = await act(w);
  expect(result).toMatchObject({
    after: { unfinished: ['trig:arm64 (half-configured)'], upgradeCommandRan: true },
    also: [
      { key: 'tool:arm64', state: { sources: ['base'], version: '2.0' } },
      { after: { status: 'half-configured' }, key: 'trig:arm64' },
    ],
    outcome: 'verified',
  });
  // Any apt command would act on it, so the next item changes nothing.
  w.apt.run = async () => {
    throw new Error('apt must not run');
  };
  const item: Item = { ...itemOf(await world().update(base), 'tool:arm64') };
  expect(await w.update({ ...base, item })).toMatchObject({
    result: {
      outcome: 'failed',
      reason: expect.stringMatching(/trig:arm64.*No package changed\.$/u),
    },
  });
});

const proposalOf = ({ proposed }: Item) => z.record(z.string(), z.json()).parse(proposed);
test.each<[string, (item: Item) => Item, Partial<Asked>, string]>([
  ['another action', (item) => ({ ...item, action: 'uninstall' }), {}, 'can only upgrade'],
  [
    'a schedule that does not name the Node',
    (item) => item,
    { schedule: 'nightly' },
    'does not name this Node',
  ],
  [
    'a package outside the run',
    (item) => item,
    { input: { packages: ['tool'] } },
    'does not cover',
  ],
  ['a package that is not managed', (item) => item, { managed: managed('tool') }, 'does not cover'],
  [
    'a package that no group selects',
    (item) => item,
    { groups: { base: ['tool'] } },
    'No group selects it any more',
  ],
  ['a key that dpkg does not know', (item) => ({ ...item, key: '-o' }), {}, 'does not cover'],
  [
    'a lower version',
    (item) => ({ ...item, proposed: { ...proposalOf(item), version: '1.0' } }),
    {},
    'differs from the plan',
  ],
  [
    'a companion that the item does not list',
    (item) => ({ ...item, proposed: { also: {}, architecture: 'arm64', version: '2.0' } }),
    {},
    'differs from the plan',
  ],
  ['no proposal', (item) => ({ ...item, proposed: null }), {}, 'differs from the plan'],
  ['another state before', (item) => ({ ...item, before: null }), {}, 'differs from the plan'],
])('an item with %s changes nothing', async (_case, edit, more, reason) => {
  const w = world();
  const result = await act(w, 'app:arm64', edit, more);
  expect(result).toMatchObject({ outcome: 'failed' });
  expect('reason' in result && result.reason).toContain(reason);
  expect('reason' in result && result.reason).toMatch(/No package changed\.$/u);
});

/** The planner held this item. The recipe account sends it to root as one to carry out. */
const forged = (item: Item): Item => ({
  action: 'upgrade',
  before: item.before,
  key: item.key,
  privileged: true,
  proposed: {
    also: { 'other:arm64': { architecture: 'arm64', version: '2.0' } },
    architecture: 'arm64',
    version: '2.0',
  },
  reason: item.reason,
});
test('a forged list does not let root move a package that the rules hold', async () => {
  const w = world({ simulations: { 'install app:arm64': upgraded('other', 'app') } });
  expect(await act(w, 'app:arm64', forged)).toMatchObject({
    outcome: 'failed',
    reason: expect.stringContaining('upgrade other:arm64, which is not managed'),
  });
});

test('a package that is already upgraded is reported without a claim, also under a new offer', async () => {
  const w = world();
  const { items } = { items: itemsOf(await w.update(base)) };
  w.dpkg('app', ok, '2.0');
  w.dpkg('libapp', ok, '2.0');
  const [item] = items;
  const done = {
    kind: 'acted',
    result: {
      after: { upgradeCommandRan: false, version: '2.0' },
      outcome: 'verified',
      state: { version: '2.0' },
    },
  };
  expect(await w.update({ ...base, item: item! })).toMatchObject(done);
  const later = world({
    candidates: { 'app:arm64': { version: '9.0' } },
    packages: [['app', 'arm64', ok, '9.0']],
  });
  expect(await later.update({ ...base, item: item! })).toMatchObject({
    result: { after: { upgradeCommandRan: false, version: '9.0' }, outcome: 'verified' },
  });
});

test('a companion that an earlier item moved may be missing from the transaction', async () => {
  const simulations = { 'install app:arm64': upgraded('libapp', 'app') };
  const w = world({ simulations });
  const item = itemOf(await w.update(base), 'app:arm64');
  const now = world({
    packages: [...installed('app', 'tool'), ['libapp', 'arm64', ok, '2.0']],
    simulations: { 'install app:arm64': upgraded('app') },
  });
  now.apt.run = async (_operands, { check }) => {
    expect(await check(listed(...both('app', '1.0', '2.0')))).toBe(true);
    now.dpkg('app', ok, '2.0');
    return ran();
  };
  const reply = await now.update({ ...base, item });
  expect(reply).toMatchObject({ result: { also: [], outcome: 'verified' } });
});

test('another tool that finishes the same upgrade during the wait is not claimed', async () => {
  const w = world();
  w.apt.run = async () => {
    // Apt found nothing left to do, so it never asked.
    w.dpkg('app', ok, '2.0');
    w.dpkg('libapp', ok, '2.0');
    return ran({ asked: false });
  };
  expect(await act(w)).toMatchObject({
    after: { upgradeCommandRan: false },
    outcome: 'verified',
  });
});

test('a difference under the lock, a busy lock and a failed script each say what changed', async () => {
  const differs = world();
  differs.apt.run = async (_operands, { check }) => {
    expect(await check(listed(...appList, ...both('other', '1.0', '2.0')))).toBe(false);
    return ran();
  };
  expect(await act(differs)).toMatchObject({
    outcome: 'failed',
    reason: expect.stringMatching(/change other:arm64 from 1\.0 to 2\.0.*No package changed\.$/u),
  });
  const busy = world();
  busy.apt.run = async () => ran({ asked: false, messages: 'E: Could not get lock /var/lib' });
  expect(await act(busy)).toMatchObject({
    outcome: 'failed',
    reason: expect.stringMatching(/^Another package tool .*No package changed\.$/u),
  });
  const script = world();
  script.apt.run = async (_operands, { check }) => {
    expect(await check(listed(...appList))).toBe(true);
    script.dpkg('libapp', ok, '2.0');
    return ran();
  };
  const result = await act(script);
  expect(result).toMatchObject({
    also: [{ key: 'libapp:arm64' }],
    outcome: 'failed',
    reason: 'Apt did not change this package.',
  });
});

test.each([false, true])(
  'a new version that is withdrawn is no upgrade by anybody (during the wait: %s)',
  async (during) => {
    const w = world();
    const item = itemOf(await w.update(base), 'app:arm64');
    const withdraw = () => {
      w.tables.candidates = Object.assign(w.tables.candidates, { 'app:arm64': { version: '1.0' } });
    };
    w.apt.run = async () => {
      withdraw();
      // The version that apt was asked for is gone, so it ends before it asks.
      return ran({ asked: false });
    };
    if (!during) {
      withdraw();
    }
    expect(await w.update({ ...base, item })).toMatchObject({
      result: {
        outcome: 'failed',
        reason: expect.stringMatching(/differs from the plan.*No package changed\.$/u),
      },
    });
  },
);

test.each([false, true])(
  'a downgrade by another tool is no upgrade (during the wait: %s)',
  async (during) => {
    const w = world({
      candidates: { 'app:arm64': { version: '9.0' } },
      packages: [['app', 'arm64', ok, '2.0']],
      simulations: {
        'install app:arm64': demo(
          up('app', '2.0', '9.0'),
          '1 upgraded, 0 newly installed, 0 to remove',
        ),
      },
    });
    const item = itemOf(await w.update({ ...base, input: { packages: ['app'] } }), 'app:arm64');
    expect(item).toMatchObject({ action: 'upgrade', proposed: { version: '9.0' } });
    const downgrade = () => {
      w.dpkg('app', ok, '1.0');
      Object.assign(w.tables.candidates, { 'app:arm64': { version: '1.0' } });
    };
    w.apt.run = async () => {
      downgrade();
      return ran({ asked: false });
    };
    if (!during) {
      downgrade();
    }
    expect(await w.update({ ...base, item })).toMatchObject({
      result: { outcome: 'failed', reason: expect.stringMatching(/No package changed\.$/u) },
    });
  },
);

test('a forged version never reaches a command', async () => {
  const w = world();
  const item = itemOf(await w.update(base), 'app:arm64');
  w.dpkg('app', ok, '2.0');
  const version = '--force-all';
  const wrong = { ...item, before: { architecture: 'arm64', version } };
  expect(await w.update({ ...base, item: wrong })).toMatchObject({
    result: { outcome: 'failed' },
  });
  expect(w.calls.flat()).not.toContain(version);
});

test.each([
  ['unpacks a newer version', 'install ok unpacked', '9.0'],
  ['purges it', 'unknown ok not-installed', ''],
])('a tool that %s right afterwards changes no claim', async (_case, dpkgStatus, version) => {
  const w = world();
  w.apt.run = async (_operands, { check }) => {
    expect(await check(listed(...appList))).toBe(true);
    w.dpkg('app', ok, '2.0');
    w.dpkg('libapp', ok, '2.0');
    // The first listing from here on judges the upgrade. The other tool comes before the second.
    let listings = 0;
    const { calls } = w;
    calls.push = (...args) => {
      if (args[0]?.[1] === '--print-architecture' && (listings += 1) === 2) {
        w.dpkg('app', dpkgStatus, version);
      }
      return Array.prototype.push.apply(calls, args);
    };
    return ran();
  };
  expect(await act(w)).toMatchObject({
    after: { status: 'installed', upgradeCommandRan: true, version: '2.0' },
    outcome: 'verified',
    state: { version: '2.0' },
  });
});

test('an upgrade that its publisher stops during the wait does not run', async () => {
  const w = world();
  w.apt.run = async (_operands, { check }) => {
    Object.assign(w.tables.candidates, { 'app:arm64': { phased: true, version: '2.0' } });
    Object.assign(w.tables.simulations, {
      upgrade: `The following upgrades have been deferred due to phasing:\n  app\n${demo('', '0 upgraded, 0 newly installed, 0 to remove')}`,
    });
    expect(await check(listed(...appList))).toBe(false);
    return ran();
  };
  expect(await act(w)).toMatchObject({
    outcome: 'failed',
    reason: expect.stringMatching(/Released in phases.*app:arm64\. No package changed\.$/u),
  });
});

test('nothing is claimed when the database cannot be read afterwards', async () => {
  const w = world();
  w.apt.run = async (_operands, { check }) => {
    expect(await check(listed(...appList))).toBe(true);
    w.broken.add('dpkg-query');
    return ran();
  };
  expect(await act(w)).toMatchObject({ outcome: 'uncertain' });
});

test('a reviewed plan allows a package of the same source and leaves it unmanaged', async () => {
  const w = world();
  const planned = await w.change(
    { base: { packages: ['app'] } },
    { handBack: false, managed: managed('app') },
  );
  expect(planned).toMatchObject({
    kind: 'planned',
    steps: [
      { action: 'upgrade', key: 'app:arm64' },
      {
        action: 'upgrade',
        key: 'libapp:arm64',
        privileged: true,
        reason:
          'It is from the same source as a selected package that this plan upgrades. It stays unmanaged.',
      },
    ],
  });
  w.apt.run = async (operands, { check }) => {
    expect(operands).toEqual(['app:arm64=2.0']);
    expect(await check(listed(...appList))).toBe(true);
    w.dpkg('app', ok, '2.0');
    w.dpkg('libapp', ok, '2.0');
    return ran();
  };
  const reviewed = 'steps' in planned ? planned.steps! : [];
  expect(
    await w.change(
      { base: { packages: ['app'] } },
      { handBack: false, managed: managed('app'), reviewed },
    ),
  ).toMatchObject({
    results: [
      { key: 'app:arm64', state: { version: '2.0' } },
      { key: 'libapp:arm64', outcome: 'verified', state: null },
    ],
  });
});

test('a plan that only installs a package lets no installed one of its source move', async () => {
  const w = world({
    packages: installed('libapp'),
    simulations: {
      'install app:arm64': demo(
        `${up('libapp')}\nInst app (2.0 Lab:lab [arm64])`,
        '1 upgraded, 1 newly installed, 0 to remove',
      ),
    },
  });
  expect(
    await w.change({ base: { packages: ['app'] } }, { handBack: false, managed: {} }),
  ).toMatchObject({
    kind: 'blocked',
    reason: 'Apt would upgrade libapp:arm64, which no group selects.',
  });
});
