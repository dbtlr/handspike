import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { programHost } from '../executor/contract-suite.js';
import type { RunOptions, RunResult } from '../executor/executor.js';
import { localExecutor } from '../executor/local.js';
import { scriptedExecutor } from '../executor/scripted.js';
import {
  handspikeMiseFile,
  locateScript,
  miseAdapter,
  miseFolders,
  miseLaunchers,
  miseOverride,
  outranksHandspike,
  readMise,
  runScript,
} from './mise.js';
import { miseItem } from './schema.js';

const ok = (stdout = '', stderr = ''): RunResult => ({ code: 0, stdout, stderr });

/** One `mise ls --json` entry, in the shape mise 2026.12.7 prints. */
const entry = (
  home: string,
  version: string,
  fields: { requested?: string; source?: string; installed?: boolean; active?: boolean } = {},
) => ({
  version,
  ...(fields.requested === undefined ? {} : { requested_version: fields.requested }),
  install_path: `${home}/.local/share/mise/installs/x/${version}`,
  ...(fields.source === undefined
    ? {}
    : { source: { type: 'mise.toml', path: `${home}/${fields.source}` } }),
  installed: fields.installed ?? true,
  active: fields.active ?? fields.source !== undefined,
});

type Answers = Record<string, RunResult | undefined>;

/**
 * A machine whose `/bin/sh` answers the locate script and runs the scripted mise through the run
 * script, keyed by mise's arguments.
 */
function machine(answers: (home: string) => Answers, located = 'found 0 yes\n') {
  const home = makeScratchDirectory('mise-read');
  const scripted = answers(home);
  const runs: { mode: string; launcher: string; args: string; options?: RunOptions }[] = [];
  const executor = scriptedExecutor(home, {
    '/bin/sh': (args, options) => {
      if (args[1] === locateScript) {
        return located === '' ? undefined : ok(located);
      }
      if (args[1] !== runScript) {
        throw new Error('unexpected shell script');
      }
      const [mode = '', launcher = '', ...rest] = args.slice(3);
      const key = rest.join(' ');
      runs.push({ mode, launcher, args: key, ...(options ? { options } : {}) });
      if (!Object.hasOwn(scripted, key)) {
        throw new Error(`unscripted mise ${key}`);
      }
      return scripted[key];
    },
    mise: () => {
      throw new Error('mise on PATH must never run');
    },
  });
  return { home, executor, runs };
}

const conf = '.config/mise/conf.d/handspike.toml';
const globalConfig = '.config/mise/config.toml';
const globalConfigTilde = '~/.config/mise/config.toml';

/** A Node with node 20.1.0 and 22.4.1 installed, node "22" and jq "latest" in handspike.toml. */
const settled = (home: string): Answers => ({
  'ls --installed --json': ok(
    JSON.stringify({
      jq: [entry(home, '1.7.1', { requested: 'latest', source: conf })],
      node: [entry(home, '20.1.0'), entry(home, '22.4.1', { requested: '22', source: conf })],
      'npm:prettier': [entry(home, '3.3.3')],
    }),
  ),
  'config ls --json': ok(
    JSON.stringify([{ path: `${home}/${conf}`, tools: ['node', 'jq'], override: false }]),
  ),
  'ls --json': ok(
    JSON.stringify({
      jq: [entry(home, '1.7.1', { requested: 'latest', source: conf })],
      node: [entry(home, '20.1.0'), entry(home, '22.4.1', { requested: '22', source: conf })],
      'npm:prettier': [entry(home, '3.3.3')],
    }),
  ),
  'ls --prunable --json': ok(JSON.stringify({ node: [entry(home, '20.1.0')] })),
  'outdated --json': ok(
    JSON.stringify({
      jq: {
        name: 'jq',
        requested: 'latest',
        current: '1.7.1',
        bump: null,
        latest: '1.8.2',
        source: { type: 'mise.toml', path: `${home}/${conf}` },
      },
    }),
  ),
});

test('mise is looked for only in its known folders, and its folders are checked for write access', () => {
  const home = '/home/user';
  expect(miseLaunchers(home)).toEqual([
    '/home/user/.local/bin/mise',
    '/opt/homebrew/bin/mise',
    '/usr/local/bin/mise',
    '/home/linuxbrew/.linuxbrew/bin/mise',
    '/usr/bin/mise',
  ]);
  expect(miseFolders(home)).toEqual([
    '/home/user/.local/share/mise',
    '/home/user/.local/state/mise',
    '/home/user/.config/mise',
    '/home/user/.config/mise/conf.d',
  ]);
});

test('without mise in a known folder nothing is installed, and no mise runs', async () => {
  const { executor, runs } = machine(() => ({}), 'none\n');
  expect(await readMise(executor, ['node'])).toEqual({
    installed: false,
    writable: false,
    rows: [],
    tools: [],
  });
  expect(runs).toEqual([]);
});

test('something at a known place that is not mise fails the reading', async () => {
  const { executor } = machine(() => ({}), 'unknown\n');
  await expect(readMise(executor, [])).rejects.toThrow('could not be verified');
});

test('every installed tool is a row with its versions, a direct reason when a global file asks for it, and update status only then', async () => {
  const { executor, runs, home } = machine(settled);
  const reading = await readMise(executor, ['node', 'jq', 'ripgrep']);
  expect(reading.installed).toBe(true);
  expect(reading.writable).toBe(true);
  expect(reading.rows).toEqual([
    { manager: 'mise', name: 'jq', versions: ['1.7.1'], reason: 'direct', outdated: true },
    {
      manager: 'mise',
      name: 'node',
      versions: ['20.1.0', '22.4.1'],
      reason: 'direct',
      outdated: false,
    },
    { manager: 'mise', name: 'npm:prettier', versions: ['3.3.3'], reason: 'unknown' },
  ]);
  expect(reading.tools).toEqual([
    {
      name: 'node',
      files: [handspikeMiseFile],
      source: handspikeMiseFile,
      requested: '22',
      resolved: '22.4.1',
      met: true,
      prunable: ['20.1.0'],
    },
    {
      name: 'jq',
      files: [handspikeMiseFile],
      source: handspikeMiseFile,
      requested: 'latest',
      resolved: '1.7.1',
      met: true,
      prunable: [],
    },
    { name: 'ripgrep', files: [], source: null, requested: null, met: false, prunable: [] },
  ]);
  expect(runs.every((run) => run.launcher === join(home, '.local/bin/mise'))).toBe(true);
  expect(runs.every((run) => run.options?.cwd === '/')).toBe(true);
  // Every read is offline except the update check.
  expect(runs.map((run) => [run.mode, run.args])).toEqual([
    ['read', 'ls --installed --json'],
    ['read', 'config ls --json'],
    ['read', 'ls --json'],
    ['check', 'outdated --json'],
    ['read', 'ls --prunable --json'],
  ]);
});

test('an outranking global file overrides the entry in handspike.toml, and the reading names it', async () => {
  const { executor } = machine((home) => ({
    ...settled(home),
    'config ls --json': ok(
      JSON.stringify([
        { path: `${home}/${globalConfig}`, tools: ['node'], override: false },
        { path: `${home}/${conf}`, tools: ['node'], override: false },
      ]),
    ),
    'ls --json': ok(
      JSON.stringify({
        node: [
          entry(home, '20.1.0', { requested: '20', source: globalConfig }),
          entry(home, '22.4.1'),
        ],
      }),
    ),
  }));
  const [node] = (await readMise(executor, ['node'])).tools;
  expect(node).toEqual({
    name: 'node',
    files: ['~/.config/mise/config.toml', handspikeMiseFile],
    source: '~/.config/mise/config.toml',
    requested: null,
    resolved: '20.1.0',
    met: false,
    prunable: ['20.1.0'],
  });
});

test('an entry whose pin no installed version meets is not met', async () => {
  const { executor } = machine((home) => ({
    ...settled(home),
    'ls --json': ok(
      JSON.stringify({
        node: [
          entry(home, '18', { requested: '18', source: conf, installed: false }),
          entry(home, '20.1.0'),
        ],
      }),
    ),
  }));
  const [node] = (await readMise(executor, ['node'])).tools;
  expect(node).toMatchObject({ source: handspikeMiseFile, requested: '18', met: false });
});

test('a tool name keeps its letter case and its backend prefix', async () => {
  const { executor } = machine((home) => ({
    'ls --installed --json': ok(JSON.stringify({ 'github:Owner/Repo': [entry(home, '1.0.0')] })),
    'config ls --json': ok('[]'),
    'ls --json': ok(JSON.stringify({ 'github:Owner/Repo': [entry(home, '1.0.0')] })),
    'ls --prunable --json': ok('{}'),
  }));
  const reading = await readMise(executor, ['github:owner/repo']);
  expect(reading.rows.map((row) => row.name)).toEqual(['github:Owner/Repo']);
  expect(reading.tools[0]?.source).toBeNull();
});

test('no update check runs when no global file asks for an installed tool', async () => {
  const { executor, runs } = machine((home) => ({
    'ls --installed --json': ok(JSON.stringify({ node: [entry(home, '20.1.0')] })),
    'config ls --json': ok('[]'),
    'ls --json': ok(JSON.stringify({ node: [entry(home, '20.1.0')] })),
  }));
  const reading = await readMise(executor, []);
  expect(reading.rows).toEqual([
    { manager: 'mise', name: 'node', versions: ['20.1.0'], reason: 'unknown' },
  ]);
  expect(runs.map((run) => run.args)).not.toContain('outdated --json');
});

test.each([
  ['a listing that fails', { 'ls --installed --json': { code: 1, stdout: '', stderr: 'boom' } }],
  ['a listing that cannot start', { 'ls --installed --json': undefined }],
  ['a listing in an unknown shape', { 'ls --json': ok('{"node": "22"}') }],
])('%s fails the reading without quoting mise', async (_name, broken) => {
  const { executor } = machine((home) => ({ ...settled(home), ...broken }));
  const reading = readMise(executor, ['node']);
  await expect(reading).rejects.toThrow(/^mise /u);
  await expect(reading).rejects.not.toThrow('boom');
});

test('changes write only handspike.toml, by its absolute path, and never quote mise', async () => {
  const { executor, runs, home } = machine((at) => ({
    [`use --fuzzy --path ${at}/${conf} node@22`]: ok(),
    [`use --fuzzy --path ${at}/${conf} jq`]: ok(),
    [`use --pin --path ${at}/${conf} --minimum-release-age 7d npm:prettier@3.3.3`]: {
      code: 1,
      stdout: '',
      stderr: 'https://user:tok3n@example.com',
    },
    [`unuse --no-prune --path ${at}/${conf} ripgrep`]: ok(),
    'prune --tools ripgrep': ok(),
  }));
  const install = { launcher: join(home, '.local/bin/mise'), writable: true };
  const item = (fields: object) => miseItem.parse({ manager: 'mise', state: 'present', ...fields });
  expect(
    await miseAdapter.use(executor, install, item({ name: 'node', version: '22' }), false),
  ).toEqual({
    ok: true,
    detail: `ran mise use --fuzzy --path ${home}/${conf} node@22`,
  });
  await miseAdapter.use(executor, install, item({ name: 'jq' }), true);
  expect(
    await miseAdapter.use(
      executor,
      install,
      item({ name: 'npm:prettier', version: '3.3.3', options: { minimumReleaseAge: '7d' } }),
      false,
      true,
    ),
  ).toEqual({
    ok: false,
    detail: `mise use --pin --path ${home}/${conf} --minimum-release-age 7d npm:prettier@3.3.3 exited with code 1`,
  });
  const ripgrep = item({ name: 'ripgrep', state: 'absent' });
  await miseAdapter.unuse(executor, install, ripgrep);
  await miseAdapter.prune(executor, install, ripgrep);
  expect(runs.map((run) => run.mode)).toEqual([
    'change',
    'change-offline',
    'change',
    'change',
    'change',
  ]);
});

/** A launcher that prints its arguments, its folder, and the variables mise reads. */
function printingLauncher() {
  const folder = makeScratchDirectory('mise-launcher');
  const launcher = join(folder, 'mise');
  writeFileSync(launcher, '#!/bin/sh\nprintf "%s\\n" "$PWD" "$@"\nenv | grep "^MISE_" | sort\n');
  chmodSync(launcher, 0o755);
  return launcher;
}

test('the run script drops every MISE_ variable the account set and runs mise as asked', () => {
  const launcher = printingLauncher();
  const run = (mode: string) =>
    spawnSync('/bin/sh', ['-c', runScript, 'handspike-mise', mode, launcher, 'ls', '--json'], {
      cwd: '/',
      env: {
        PATH: '/usr/bin:/bin',
        MISE_GLOBAL_CONFIG_FILE: '/elsewhere.toml',
        MISE_CONFIG_DIR: '/elsewhere',
        MISE_OFFLINE: '1',
        MISE_ENV: 'work',
      },
      encoding: 'utf8',
    }).stdout.split('\n');
  // The settings variables override the account's global [settings] (see runScript).
  const settings = ['MISE_AUTO_INSTALL=0', 'MISE_LOG_LEVEL=warn', 'MISE_NO_ENV=1'];
  expect(run('read')).toEqual([
    '/',
    'ls',
    '--json',
    ...settings,
    'MISE_OFFLINE=1',
    'MISE_QUIET=0',
    '',
  ]);
  expect(run('check')).toEqual([
    '/',
    'ls',
    '--json',
    ...settings,
    'MISE_OFFLINE=0',
    'MISE_QUIET=0',
    '',
  ]);
  expect(run('change')).toEqual([
    '/',
    'ls',
    '--json',
    ...settings,
    'MISE_OFFLINE=0',
    'MISE_QUIET=0',
    'MISE_YES=1',
    '',
  ]);
  expect(run('change-offline')).toContain('MISE_OFFLINE=1');
});

/** Runs the locate script for real against a scratch home with `paths` created. */
function locate(setup: (home: string) => void) {
  const home = makeScratchDirectory('mise-locate');
  setup(home);
  const folders = miseFolders(home);
  const launchers = miseLaunchers(home).map((path) =>
    path.startsWith(home) ? path : join(home, 'absent', path),
  );
  return spawnSync(
    '/bin/sh',
    ['-c', locateScript, 'sh', String(folders.length), ...folders, ...launchers],
    { env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, encoding: 'utf8' },
  ).stdout.trim();
}

const launcherAt = (home: string) => {
  mkdirSync(join(home, '.local/bin'), { recursive: true });
  writeFileSync(join(home, '.local/bin/mise'), '#!/bin/sh\n');
  chmodSync(join(home, '.local/bin/mise'), 0o755);
};

test('the locate script finds the first launcher, and counts a missing folder under a writable parent as writable', () => {
  expect(locate(launcherAt)).toBe('found 0 yes');
  expect(locate(() => {})).toBe('none');
});

test('the locate script reports a mise folder the account cannot write', () => {
  expect(
    locate((home) => {
      launcherAt(home);
      mkdirSync(join(home, '.config/mise'), { recursive: true });
      chmodSync(join(home, '.config/mise'), 0o555);
    }),
  ).toBe('found 0 no');
});

test('the locate script cannot verify something at a launcher place that is not an executable file', () => {
  expect(locate((home) => mkdirSync(join(home, '.local/bin/mise'), { recursive: true }))).toBe(
    'unknown',
  );
});

// The real mise of the machine the tests run on, found on the test's PATH. CI installs it.
const realMise = Bun.which('mise');

test.skipIf(realMise === null && !process.env.CI)(
  'with the real mise, offline, an outranking global file overrides handspike.toml and the reading names it',
  async () => {
    const home = makeScratchDirectory('mise-real');
    const write = (path: string, text: string) => {
      mkdirSync(join(home, path, '..'), { recursive: true });
      writeFileSync(join(home, path), text);
    };
    mkdirSync(join(home, '.local/bin'), { recursive: true });
    symlinkSync(realMise ?? 'mise', join(home, '.local/bin/mise'));
    for (const version of ['20.1.0', '22.4.1']) {
      mkdirSync(join(home, '.local/share/mise/installs/node', version), { recursive: true });
    }
    write(conf, '[tools]\nnode = "22"\n');
    // The account's own mise variables would turn conf.d off; the adapter drops them.
    const loom = programHost(home);
    const executor = localExecutor(
      { ...loom, env: { ...loom.env, MISE_GLOBAL_CONFIG_FILE: join(home, 'other.toml') } },
      new AbortController().signal,
    );
    const install = await miseAdapter.locate(executor);
    expect(install).toEqual({ launcher: join(home, '.local/bin/mise'), writable: true });
    const read = async () => (await miseAdapter.configured(executor, install!)).get('node');
    expect(await read()).toEqual({
      files: [handspikeMiseFile],
      source: handspikeMiseFile,
      requested: '22',
      resolved: '22.4.1',
      met: true,
    });
    write(globalConfig, '[tools]\nnode = "20"\n');
    expect(await read()).toMatchObject({
      source: '~/.config/mise/config.toml',
      requested: null,
    });
    rmSync(join(home, globalConfig));
    write('.config/mise/conf.d/aa.toml', '[tools]\nnode = "20"\n');
    expect(await read()).toMatchObject({ source: handspikeMiseFile, requested: '22' });
    write('.config/mise/conf.d/zz.toml', '[tools]\nnode = "20"\n');
    expect(await read()).toMatchObject({ source: '~/.config/mise/conf.d/zz.toml' });
    expect((await read())?.files.toSorted()).toEqual([
      '~/.config/mise/conf.d/aa.toml',
      handspikeMiseFile,
      '~/.config/mise/conf.d/zz.toml',
    ]);
  },
);

// A closed local port stands in for unreachable sources, so the check fails without the network.
const unreachable = 'http://127.0.0.1:9';
// mise retries its sources before it gives up, which takes three to five seconds, so the check
// needs more than the default five-second timeout.
const unreachableCheckTimeout = 20_000;

for (const settings of [
  'quiet = true',
  'log_level = "error"',
  'offline = true',
  'offline = true\nquiet = true',
]) {
  test.skipIf(realMise === null && !process.env.CI)(
    `with the real mise, an update check that cannot reach its sources rejects even with ${settings} in the global settings`,
    async () => {
      const home = makeScratchDirectory('mise-real');
      mkdirSync(join(home, '.local/bin'), { recursive: true });
      symlinkSync(realMise ?? 'mise', join(home, '.local/bin/mise'));
      mkdirSync(join(home, '.local/share/mise/installs/node/22.4.1'), { recursive: true });
      mkdirSync(join(home, '.config/mise/conf.d'), { recursive: true });
      writeFileSync(join(home, conf), '[tools]\nnode = "latest"\n');
      writeFileSync(join(home, globalConfig), `[settings]\n${settings}\n`);
      const loom = programHost(home);
      const proxies = { HTTPS_PROXY: unreachable, HTTP_PROXY: unreachable, ALL_PROXY: unreachable };
      const executor = localExecutor(
        { ...loom, env: { ...loom.env, ...proxies } },
        new AbortController().signal,
      );
      const install = (await miseAdapter.locate(executor))!;
      await expect(miseAdapter.outdated(executor, install)).rejects.toThrow(
        'mise could not reach its sources',
      );
    },
    unreachableCheckTimeout,
  );
}

test.skipIf(realMise === null && !process.env.CI)(
  'with the real mise, offline, an omitted version takes an installed tool under management, and unuse removes only its entry',
  async () => {
    const home = makeScratchDirectory('mise-real');
    mkdirSync(join(home, '.local/bin'), { recursive: true });
    symlinkSync(realMise ?? 'mise', join(home, '.local/bin/mise'));
    mkdirSync(join(home, '.local/share/mise/installs/node/22.4.1'), { recursive: true });
    mkdirSync(join(home, '.config/mise/conf.d'), { recursive: true });
    const executor = localExecutor(programHost(home), new AbortController().signal);
    const install = (await miseAdapter.locate(executor))!;
    const node = miseItem.parse({ manager: 'mise', name: 'node', state: 'present' });
    expect((await miseAdapter.use(executor, install, node, true)).ok).toBe(true);
    const file = join(home, conf);
    expect(await Bun.file(file).text()).toBe('[tools]\nnode = "latest"\n');
    expect((await miseAdapter.configured(executor, install)).get('node')).toMatchObject({
      source: handspikeMiseFile,
      requested: 'latest',
      resolved: '22.4.1',
      met: true,
    });
    expect((await miseAdapter.unuse(executor, install, { ...node, state: 'absent' })).ok).toBe(
      true,
    );
    expect(await Bun.file(file).text()).not.toContain('node');
    expect((await miseAdapter.installed(executor, install)).get('node')).toEqual(['22.4.1']);
  },
);

test('the global files that outrank handspike.toml are the contract’s, and conf.d files that sort after it', () => {
  for (const file of [
    '~/.config/mise/config.override.toml',
    '~/.config/mise/config.local.toml',
    '~/.config/mise/mise.toml',
    '~/.config/mise/config.toml',
    '~/.config/mise/conf.d/zz.toml',
  ]) {
    expect(outranksHandspike(file)).toBe(true);
  }
  for (const file of [
    '~/.config/mise/conf.d/aa.toml',
    handspikeMiseFile,
    '~/mise.toml',
    '/etc/mise/config.toml',
  ]) {
    expect(outranksHandspike(file)).toBe(false);
  }
});

test('a lower file that mise resolves overrides only once handspike.toml also asks for the tool', () => {
  const aa = '~/.config/mise/conf.d/aa.toml';
  expect(miseOverride({ files: [aa], source: aa })).toBeNull();
  expect(miseOverride({ files: [handspikeMiseFile, aa], source: aa })).toBe(aa);
  expect(miseOverride({ files: [globalConfigTilde], source: globalConfigTilde })).toBe(
    globalConfigTilde,
  );
  expect(miseOverride({ files: [handspikeMiseFile], source: handspikeMiseFile })).toBeNull();
});

test('mise chooses the newest numeric release in a range from the age-filtered list only', async () => {
  const all = [
    { version: '18.10.0' },
    { version: '18.2.0' },
    { version: '19.0.0' },
    { version: '19.1.0-beta.1' },
  ];
  const { executor, runs } = machine(() => ({
    'ls-remote --json --minimum-release-age 0s node': ok(JSON.stringify(all)),
    'ls-remote --json --minimum-release-age 7d node': ok(JSON.stringify(all.slice(1))),
    'ls-remote --json node': ok(JSON.stringify(all.slice(1))),
  }));
  const install = (await miseAdapter.locate(executor))!;
  const item = miseItem.parse({
    manager: 'mise',
    name: 'node',
    state: 'present',
    version: '>=18 <19',
  });
  expect(
    await miseAdapter.offer(
      executor,
      install,
      { ...item, options: { minimumReleaseAge: '7d' } },
      '18.1.0',
    ),
  ).toEqual({
    outdated: true,
    candidate: '19.0.0',
    update: { status: 'eligible', target: '18.2.0' },
  });
  expect(
    await miseAdapter.offer(
      executor,
      install,
      { ...item, options: { minimumReleaseAge: '0s' } },
      '18.1.0',
    ),
  ).toMatchObject({ update: { status: 'eligible', target: '18.10.0' } });
  expect(await miseAdapter.offer(executor, install, item, '18.2.0')).toMatchObject({
    outdated: true,
    update: { status: 'held', reason: expect.stringContaining('age') },
  });
  expect(runs.at(-1)?.args).toBe('ls-remote --json node');
});

test('mise refuses to infer current from an empty or failed discovery', async () => {
  const { executor } = machine(() => ({
    'ls-remote --json --minimum-release-age 0s node': ok('[]'),
  }));
  const install = (await miseAdapter.locate(executor))!;
  expect(
    await miseAdapter.offer(
      executor,
      install,
      miseItem.parse({ manager: 'mise', name: 'node', version: '22', state: 'present' }),
      '22.1.0',
    ),
  ).toEqual({ update: { status: 'unknown', reason: expect.any(String) } });
});

test.each([
  ['an update check that fails', { 'outdated --json': { code: 1, stdout: '', stderr: '' } }],
  [
    'an update check that could not reach its sources',
    {
      'outdated --json': ok(
        '{}',
        'mise WARN  Remote versions cannot be fetched for jqlang/jq: error sending request\n',
      ),
    },
  ],
])('%s leaves installed tools visible and availability unknown', async (_name, broken) => {
  const { executor } = machine((home) => ({ ...settled(home), ...broken }));
  expect((await readMise(executor, ['node'])).rows[0]).toMatchObject({
    name: 'jq',
    update: { status: 'unknown' },
  });
});

test.each(['1.8', 'latest'])(
  'an active release excluded by the inherited age is held for %s',
  async (version) => {
    const { executor } = machine(() => ({
      'ls-remote --json --minimum-release-age 0s jq': ok(
        '[{"version":"1.8.1"},{"version":"1.8.2"}]',
      ),
      'ls-remote --json jq': ok('[{"version":"1.8.1"}]'),
      'latest --minimum-release-age 0s jq': ok('1.8.2'),
      'latest jq': ok('1.8.1'),
    }));
    const install = (await miseAdapter.locate(executor))!;
    const item = miseItem.parse({ manager: 'mise', name: 'jq', version, state: 'present' });
    expect(await miseAdapter.offer(executor, install, item, '1.8.2')).toMatchObject({
      candidate: '1.8.2',
      update: { status: 'held', reason: expect.stringContaining('age') },
    });
  },
);
