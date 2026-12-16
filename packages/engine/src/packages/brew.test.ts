import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import type { RunOptions, RunResult } from '../executor/executor.js';
import { scriptedExecutor } from '../executor/scripted.js';
import { brewAdapter, homebrewTrees, locateScript, matchesPackage, readBrew } from './brew.js';
import type { BrewRow } from './brew.js';
import { brewItem as packageItem } from './schema.js';
import type { BrewItem as PackageItem } from './schema.js';

const launcher = '/opt/homebrew/bin/brew';
const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });

/** Answers from real `brew` 6.0.22 shapes, keyed by the arguments. */
function brew(answers: Record<string, RunResult | undefined>) {
  const env: Record<string, RunOptions['env']> = {};
  const program = (args: readonly string[], options?: RunOptions) => {
    const key = args.join(' ');
    env[key] = options?.env;
    if (!Object.hasOwn(answers, key)) {
      throw new Error(`unscripted brew ${key}`);
    }
    return answers[key];
  };
  return { program, env };
}

const listing = {
  'list --formula --versions': ok('hello 2.12.1\nopenssl@3 3.4.0 3.3.2\ntools 1.0\n'),
  'list --formula --full-name': ok('example/tap/tools\nhello\nopenssl@3\n'),
  'list --formula --installed-on-request': ok('hello\n'),
  'list --formula --no-installed-on-request': ok('openssl@3\n'),
  'list --cask --versions': ok('firefox 133.0\nexample-app 1.2,3\n'),
  'list --cask --full-name': ok('example/tap/example-app\nfirefox\n'),
  tap: ok('example/tap\nhomebrew/cask-fonts\n'),
};

function fixture(answers: Record<string, RunResult | undefined>, located = 'found 0 yes own\n') {
  const home = makeScratchDirectory('brew-read');
  const fake = brew(answers);
  const sh: { args?: readonly string[]; env?: RunOptions['env'] } = {};
  const executor = scriptedExecutor(home, {
    '/bin/sh': (args, options) => {
      sh.args = args;
      sh.env = options?.env;
      return located === '' ? undefined : ok(located);
    },
    [launcher]: fake.program,
    '/usr/local/Homebrew/bin/brew': fake.program,
    brew: () => {
      throw new Error('brew on PATH must never run');
    },
  });
  return { home, executor, env: fake.env, sh };
}

const item = (fields: Partial<PackageItem> & { name: string }): PackageItem =>
  packageItem.parse({
    manager: 'brew',
    kind: 'formula',
    state: 'present',
    greedy: false,
    ...fields,
  });

const outdatedJson = (formulae: string[], casks: string[]) =>
  JSON.stringify({
    formulae: formulae.map((name) => ({
      name,
      installed_versions: ['1'],
      current_version: '3.5.0',
      pinned: false,
      pinned_version: null,
    })),
    casks: casks.map((name) => ({
      name,
      installed_versions: ['1'],
      current_version: name === 'firefox' ? '134.0' : '2',
    })),
  });

test('without Homebrew in a known tree nothing is installed, and no brew program runs', async () => {
  const { executor } = fixture({}, 'none\n');
  expect(await readBrew(executor, [])).toEqual({
    installed: false,
    writable: false,
    otherOwner: false,
    rows: [],
  });
  expect(executor.calls.map(([program]) => program)).toEqual(['/bin/sh']);
});

test('every installed formula, cask, and tap is a row under its native full name, with versions and why it was installed', async () => {
  const { executor, env, sh } = fixture({
    ...listing,
    'outdated --json=v2': ok(
      `==> Auto-updated Homebrew!\nUpdated 1 tap.\n${outdatedJson(['openssl@3'], ['example/tap/example-app'])}\n`,
    ),
  });
  const reading = await readBrew(executor, []);
  expect(reading).toMatchObject({ installed: true, writable: true, otherOwner: false });
  const row = (kind: BrewRow['kind'], name: string, rest: Partial<BrewRow>) => ({
    manager: 'brew',
    kind,
    name,
    versions: [],
    reason: 'unknown',
    outdated: false,
    ...rest,
  });
  expect(reading.rows).toEqual([
    row('formula', 'hello', { versions: ['2.12.1'], reason: 'direct' }),
    row('formula', 'openssl@3', {
      versions: ['3.4.0', '3.3.2'],
      reason: 'dependency',
      outdated: true,
      candidate: '3.5.0',
    }),
    row('formula', 'example/tap/tools', { versions: ['1.0'] }),
    row('cask', 'firefox', { versions: ['133.0'] }),
    row('cask', 'example/tap/example-app', { versions: ['1.2,3'], outdated: true, candidate: '2' }),
    row('tap', 'example/tap', {}),
    row('tap', 'homebrew/cask-fonts', {}),
  ]);
  // The tree is found by the fixed script, handed the known trees as arguments.
  expect(sh.args?.slice(0, 1)).toEqual(['-c']);
  expect(sh.args?.slice(3)).toEqual(homebrewTrees(executor.home));
  // Reason queries need the API. With it disabled, Homebrew clones its entire core tap.
  expect(
    env['list --formula --installed-on-request']?.HOMEBREW_NO_INSTALL_FROM_API,
  ).toBeUndefined();
  expect(env['list --formula --versions']).toMatchObject({
    HOMEBREW_NO_AUTO_UPDATE: '1',
    HOMEBREW_NO_INSTALL_FROM_API: '1',
  });
  expect(env['outdated --json=v2']?.HOMEBREW_NO_AUTO_UPDATE).toBe('1');
  expect(env['outdated --json=v2']?.HOMEBREW_FORCE_API_AUTO_UPDATE).toBe('1');
  expect(env['outdated --json=v2']?.HOMEBREW_UPGRADE_GREEDY).toBe('');
});

test('a formula that brew lists in both or neither request listing has an unknown reason', async () => {
  const { executor } = fixture({
    ...listing,
    'list --formula --installed-on-request': ok('hello\nopenssl@3\n'),
    'list --formula --no-installed-on-request': ok('openssl@3\n'),
    'outdated --json=v2': ok(outdatedJson([], [])),
  });
  const reasons = (await readBrew(executor, [])).rows
    .filter((r) => r.kind === 'formula')
    .map((r) => [r.name, r.reason]);
  expect(reasons).toEqual([
    ['hello', 'direct'],
    ['openssl@3', 'unknown'],
    ['example/tap/tools', 'unknown'],
  ]);
});

test('only casks opted in to greedy are checked greedily, by their installed names', async () => {
  const { executor } = fixture({
    ...listing,
    'outdated --json=v2': ok(outdatedJson([], [])),
    'outdated --cask --greedy --json=v2 firefox': { ...ok(outdatedJson([], ['firefox'])), code: 1 },
  });
  const reading = await readBrew(executor, [
    item({ kind: 'cask', name: 'Firefox', greedy: true, version: 'latest' }),
    item({ kind: 'cask', name: 'example/tap/example-app' }),
    // Not installed, so not asked about.
    item({ kind: 'cask', name: 'missing', greedy: true }),
  ]);
  expect(reading.rows.filter((r) => r.outdated).map((r) => r.name)).toEqual(['firefox']);
});

test('a read-only prefix allows API refresh without changing Homebrew, and another owner is reported', async () => {
  const { executor, env } = fixture(
    { ...listing, 'outdated --json=v2': ok(outdatedJson([], [])) },
    'found 1 no other\n',
  );
  const reading = await readBrew(executor, []);
  expect(reading).toMatchObject({ installed: true, writable: false, otherOwner: true });
  expect(executor.calls.some(([program]) => program === '/usr/local/Homebrew/bin/brew')).toBe(true);
  expect(env['outdated --json=v2']?.HOMEBREW_NO_AUTO_UPDATE).toBe('1');
  expect(env['outdated --json=v2']?.HOMEBREW_FORCE_API_AUTO_UPDATE).toBe('1');
});

test('failures fail the whole reading without native output, never an empty inventory', async () => {
  const secretish = 'fatal: https://user:tok3n@example.com/tap.git denied';
  const cases: Record<string, RunResult | undefined>[] = [
    { ...listing, 'list --formula --versions': { code: 1, stdout: '', stderr: secretish } },
    { ...listing, tap: undefined },
    // The listings disagree about which formulae are installed.
    { ...listing, 'list --formula --full-name': ok('hello\nopenssl@3\n') },
    { ...listing, 'list --cask --versions': ok('firefox\n') },
  ];
  for (const answers of cases) {
    const { executor } = fixture(answers);
    const reading = readBrew(executor, []);
    await expect(reading).rejects.toThrow(/Homebrew/);
    await reading.catch((error: Error) => {
      expect(error.message).not.toContain('example.com');
      expect(error.message).not.toContain('tok3n');
    });
  }
  for (const located of ['unknown\n', 'garbage\n', '']) {
    const { executor } = fixture(listing, located);
    await expect(readBrew(executor, [])).rejects.toThrow(/Homebrew/);
  }
});

test('the adapter reads installed rows without asking about updates', async () => {
  const { executor } = fixture(listing);
  const install = await brewAdapter.locate(executor);
  expect(install).toEqual({ launcher, writable: true, otherOwner: false });
  const rows = await brewAdapter.installed(executor, install!);
  expect(rows.map((r) => r.name)).toContain('example/tap/tools');
  expect(executor.calls.some((call) => call.includes('outdated'))).toBe(false);
  expect(executor.calls.flat().some((arg) => arg.endsWith('installed-on-request'))).toBe(false);
});

test('the adapter installs, upgrades, and removes exactly the named item, never implicitly upgrading or cleaning', async () => {
  const { executor, env } = fixture({
    'install --formula hello': ok(),
    'install --cask firefox': ok(),
    'tap example/tap': ok(),
    'upgrade --formula hello': ok(),
    'upgrade --cask firefox': ok(),
    'upgrade --cask --greedy firefox': ok(),
    'uninstall --formula hello': { code: 1, stdout: '', stderr: 'Refusing: needed by x' },
    'uninstall --cask firefox': ok(),
    'untap example/tap': ok(),
  });
  const install = { launcher, writable: true, otherOwner: false };
  const formula = item({ name: 'hello' });
  const cask = item({ kind: 'cask', name: 'firefox' });
  const greedy = item({ kind: 'cask', name: 'firefox', greedy: true });
  const tap = item({ kind: 'tap', name: 'example/tap' });
  expect(await brewAdapter.install(executor, install, formula)).toEqual({
    ok: true,
    detail: 'ran brew install --formula hello',
  });
  await brewAdapter.install(executor, install, cask);
  await brewAdapter.install(executor, install, tap);
  await brewAdapter.upgrade(executor, install, formula);
  await brewAdapter.upgrade(executor, install, cask);
  await brewAdapter.upgrade(executor, install, greedy);
  expect(await brewAdapter.remove(executor, install, formula)).toEqual({
    ok: false,
    detail: 'brew uninstall --formula hello exited with code 1',
  });
  await brewAdapter.remove(executor, install, cask);
  await brewAdapter.remove(executor, install, tap);
  expect(executor.calls.map((call) => call.slice(1).join(' '))).toEqual([
    'install --formula hello',
    'install --cask firefox',
    'tap example/tap',
    'upgrade --formula hello',
    'upgrade --cask firefox',
    'upgrade --cask --greedy firefox',
    'uninstall --formula hello',
    'uninstall --cask firefox',
    'untap example/tap',
  ]);
  for (const options of Object.values(env)) {
    expect(options).toMatchObject({
      HOMEBREW_NO_AUTO_UPDATE: '1',
      HOMEBREW_NO_AUTOREMOVE: '1',
      HOMEBREW_NO_INSTALL_UPGRADE: '1',
      HOMEBREW_NO_INSTALL_CLEANUP: '1',
      HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK: '1',
      HOMEBREW_NO_SUDO: '1',
      HOMEBREW_UPGRADE_GREEDY: '',
      HOMEBREW_UPGRADE_GREEDY_CASKS: '',
    });
  }
});

test('a row matches only its exact manager, kind, and name', () => {
  const row = (kind: BrewRow['kind'], name: string): BrewRow => ({
    manager: 'brew',
    kind,
    name,
    versions: [],
    reason: 'unknown',
    outdated: false,
  });
  const yes: [BrewRow, PackageItem][] = [
    [row('formula', 'hello'), item({ name: 'hello' })],
    [row('formula', 'hello'), item({ name: 'homebrew/core/hello' })],
    [row('formula', 'example/tap/tools'), item({ name: 'Example/Tap/tools' })],
    [row('cask', 'firefox'), item({ kind: 'cask', name: 'Firefox' })],
    [row('cask', 'firefox'), item({ kind: 'cask', name: 'homebrew/cask/firefox' })],
    [row('tap', 'example/tap'), item({ kind: 'tap', name: 'Example/Tap' })],
  ];
  const no: [BrewRow, PackageItem][] = [
    // Another tap's formula of the same short name is a different formula.
    [row('formula', 'example/tap/tools'), item({ name: 'tools' })],
    [row('formula', 'tools'), item({ name: 'example/tap/tools' })],
    [row('formula', 'python@3.13'), item({ name: 'python@3' })],
    [row('formula', 'python@3.13'), item({ name: 'python' })],
    [row('cask', 'hello'), item({ name: 'hello' })],
    [row('formula', 'example/tap'), item({ kind: 'tap', name: 'example/tap' })],
    [row('formula', 'hello'), item({ name: 'homebrew/cask/hello' })],
  ];
  expect(yes.map(([r, i]) => matchesPackage(r, i))).toEqual(yes.map(() => true));
  expect(no.map(([r, i]) => matchesPackage(r, i))).toEqual(no.map(() => false));
});

/** Runs the real locate script with real `/bin/sh` on scratch trees. */
async function locate(trees: string[], targets = '') {
  const child = Bun.spawn(['/bin/sh', '-c', locateScript, 'sh', ...trees], {
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', HANDSPIKE_BREW_FORMULAE: targets },
    stdout: 'pipe',
  });
  const out = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  return out.trim();
}

function tree(root: string, name: string) {
  const at = join(root, name);
  mkdirSync(join(at, 'bin'), { recursive: true });
  mkdirSync(join(at, 'Library/Homebrew'), { recursive: true });
  writeFileSync(join(at, 'bin/brew'), '#!/bin/sh\n');
  chmodSync(join(at, 'bin/brew'), 0o755);
  writeFileSync(join(at, 'Library/Homebrew/brew.sh'), '');
  writeFileSync(join(at, 'Library/Homebrew/brew.rb'), '');
  return at;
}

test('the locate script finds the first complete tree, its write access, and its owner, on real sh', async () => {
  const root = makeScratchDirectory('brew-trees');
  const missing = join(root, 'missing');
  expect(await locate([missing])).toBe('none');
  const first = tree(root, 'first');
  expect(await locate([missing, first])).toBe('found 1 yes own');
  // An Intel-style repository: the prefix is its parent, and Cellar beside it must be writable.
  const intel = tree(root, 'local/Homebrew');
  mkdirSync(join(root, 'local/Cellar'));
  chmodSync(join(root, 'local/Cellar'), 0o555);
  try {
    expect(await locate([intel])).toBe('found 0 no own');
  } finally {
    chmodSync(join(root, 'local/Cellar'), 0o755);
  }
  // Something at a tree that is not a complete installation holds unless a later tree is whole.
  mkdirSync(join(root, 'partial/bin'), { recursive: true });
  expect(await locate([join(root, 'partial')])).toBe('unknown');
  expect(await locate([join(root, 'partial'), first])).toBe('found 1 yes own');
});

test('explicit absence removes every keg of the named formula and leaves dependencies alone', async () => {
  const { executor, env } = fixture({
    'uninstall --formula --force hello': ok(),
    'uninstall --formula hello': ok(),
  });
  const install = { launcher, writable: true, otherOwner: false };
  const declared = item({ name: 'hello', state: 'absent' });
  await brewAdapter.remove(executor, install, declared, {
    manager: 'brew',
    kind: 'formula',
    name: 'hello',
    versions: ['2', '1'],
    reason: 'direct',
    outdated: false,
  });
  expect(executor.calls).toEqual([[launcher, 'uninstall', '--formula', '--force', 'hello']]);
  expect(env['uninstall --formula --force hello']?.HOMEBREW_NO_AUTOREMOVE).toBe('1');
});

test.each([
  'share/man/man1',
  'etc/bash_completion.d',
  'lib/pkgconfig',
  'var/homebrew/locks',
  'var/homebrew/linked',
  'var/log',
  'share',
])('a partial grant missing %s holds Homebrew writes', async (name) => {
  const root = makeScratchDirectory('brew-permissions');
  const prefix = tree(root, 'brew');
  const dir = join(prefix, name);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  chmodSync(dir, 0o555);
  try {
    expect(await locate([prefix])).toBe('found 0 no own');
  } finally {
    chmodSync(dir, 0o755);
  }
});

test('a lock or keg owned by another account must be writable before unlinking that formula', async () => {
  const prefix = tree(makeScratchDirectory('brew-partial'), 'brew');
  const locks = join(prefix, 'var/homebrew/locks');
  const keg = join(prefix, 'Cellar/jq/1.8');
  mkdirSync(locks, { recursive: true });
  mkdirSync(keg, { recursive: true });
  const lock = join(locks, 'jq.formula.lock');
  writeFileSync(lock, '', { mode: 0o444 });
  expect(await locate([prefix], 'jq')).toBe('found 0 no own');
  chmodSync(lock, 0o644);
  chmodSync(keg, 0o555);
  try {
    expect(await locate([prefix], 'jq')).toBe('found 0 no own');
    expect(await locate([prefix], 'hello')).toBe('found 0 yes own');
  } finally {
    chmodSync(keg, 0o755);
  }
  expect(await locate([prefix], 'jq')).toBe('found 0 yes own');
});

test('a named channel follows only its own latest release, and a native pin holds it', async () => {
  const channel = packageItem.parse({
    manager: 'brew',
    kind: 'formula',
    name: 'openssl@3',
    state: 'present',
    version: 'latest',
    greedy: false,
  });
  const read = async (pinned: boolean) => {
    const { executor } = fixture({
      ...listing,
      'outdated --json=v2': ok(
        JSON.stringify({
          formulae: [
            { name: 'openssl@3', current_version: '3.5.0', pinned },
            { name: 'openssl', current_version: '4.0.0' },
          ],
          casks: [],
        }),
      ),
    });
    return (await readBrew(executor, [channel])).rows.find((row) => row.name === channel.name);
  };
  expect(await read(false)).toMatchObject({
    outdated: true,
    candidate: '3.5.0',
    update: { status: 'eligible' },
  });
  expect(await read(true)).toMatchObject({
    outdated: true,
    candidate: '3.5.0',
    update: { status: 'held', reason: expect.stringContaining('pin') },
  });
});

test('Homebrew lookup failure keeps installed rows and reports an unknown update', async () => {
  const { executor } = fixture({ ...listing, 'outdated --json=v2': ok('not json') });
  expect((await readBrew(executor, [])).rows[0]).toMatchObject({
    name: 'hello',
    update: { status: 'unknown' },
  });
});

test('a named formula with an older numeric current_version in brew outdated is held against downgrade', async () => {
  const { executor } = fixture({
    ...listing,
    'list --formula --versions': ok('hello 2.12.1\nopenssl@3 3.6.4\ntools 1.0\n'),
    'outdated --json=v2': ok(
      JSON.stringify({ formulae: [{ name: 'openssl@3', current_version: '3.5.10' }], casks: [] }),
    ),
  });
  const state = await readBrew(executor, [item({ name: 'openssl@3', version: 'latest' })]);
  expect(state.rows.find((row) => row.name === 'openssl@3')).toMatchObject({
    outdated: false,
    candidate: '3.5.10',
    update: { status: 'held', reason: expect.stringContaining('downgrade') },
  });
});

test('a failed Homebrew lookup is retried while installed versions stay the same', async () => {
  const answers = { ...listing, 'outdated --json=v2': ok('not json') };
  const { executor } = fixture(answers);
  const items = [item({ name: 'hello', version: 'latest' })];
  const first = await readBrew(executor, items);
  const prior = first.rows.map((row) => ({
    ...row,
    declared: row.name === 'hello',
    installedByHandspike: false,
  }));
  expect(prior[0]?.update?.status).toBe('unknown');
  answers['outdated --json=v2'] = ok(outdatedJson(['hello'], []));
  const next = await readBrew(executor, items, prior);
  expect(next.rows[0]).toMatchObject({ candidate: '3.5.0', update: { status: 'eligible' } });
});
