import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import type { RunOptions, RunResult } from '../executor/executor.js';
import { scriptedExecutor } from '../executor/scripted.js';
import { discoveryExecutor } from '../executor/sudo.js';
import { recheck } from '../formula/drift.js';
import type { KeptThing } from '../formula/drift.js';
import { operation } from '../formula/formula.js';
import type { Formula } from '../formula/formula.js';
import { runOperations } from '../formula/run.js';
import { scriptedApt } from '../packages/apt-fixture.js';
import { scriptedMise } from '../packages/mise-fixture.js';
import { aptItem, miseItem, packageItem } from '../packages/schema.js';
import type { AptItem, MiseItem, PackageItem } from '../packages/schema.js';
import { keptPackage, packageFormula } from './packages.js';
import type { PackageInputs } from './packages.js';

const launcher = '/opt/homebrew/bin/brew';
const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });
const failed = (code = 1): RunResult => ({
  code,
  stdout: '',
  stderr: 'Error: https://user:tok3n@example.com/tap.git refused',
});

type Formulae = Map<string, { versions: string[]; reason: 'direct' | 'dependency' | 'unknown' }>;

/**
 * A scripted brew that keeps what is installed and answers as brew 6 does. The test changes its
 * state by hand to stand for changes made outside handspike.
 */
function machine() {
  const state = {
    located: 'found 0 yes own',
    formulae: new Map() as Formulae,
    casks: new Map<string, string[]>(),
    taps: new Set<string>(),
    outdated: new Set<string>(),
    /** Outdated only to a greedy check, such as an auto-updating cask. */
    greedy: new Set<string>(),
    fail: new Map<string, RunResult | undefined>(),
  };
  const envs: { args: string; env: RunOptions['env'] }[] = [];
  const short = (name: string) => name.slice(name.lastIndexOf('/') + 1);
  const official = (name: string) => name.replace(/^homebrew\/(core|cask)\//u, '');
  const listed = (names: Iterable<string>) => [...names].map((n) => `${n}\n`).join('');
  const brew = (args: readonly string[], options?: RunOptions): RunResult | undefined => {
    const key = args.join(' ');
    envs.push({ args: key, env: options?.env });
    if (state.fail.has(key)) {
      return state.fail.get(key);
    }
    const formulaRows = [...state.formulae];
    const name = official(args.at(-1) ?? '');
    switch (key) {
      case 'list --formula --versions': {
        return ok(listed(formulaRows.map(([n, f]) => `${short(n)} ${f.versions.join(' ')}`)));
      }
      case 'list --formula --full-name': {
        return ok(listed(state.formulae.keys()));
      }
      case 'list --formula --installed-on-request': {
        return ok(
          listed(formulaRows.filter(([, f]) => f.reason === 'direct').map(([n]) => short(n))),
        );
      }
      case 'list --formula --no-installed-on-request': {
        return ok(
          listed(formulaRows.filter(([, f]) => f.reason === 'dependency').map(([n]) => short(n))),
        );
      }
      case 'list --cask --versions': {
        return ok(listed([...state.casks].map(([n, v]) => `${short(n)} ${v.join(' ')}`)));
      }
      case 'list --cask --full-name': {
        return ok(listed(state.casks.keys()));
      }
      case 'tap': {
        return ok(listed(state.taps));
      }
      case 'outdated --json=v2': {
        return ok(
          `==> Auto-updated Homebrew!\n${JSON.stringify({
            formulae: formulaRows
              .filter(([n]) => state.outdated.has(n))
              .map(([n]) => ({ name: n })),
            casks: [...state.casks.keys()]
              .filter((n) => state.outdated.has(n))
              .map((n) => ({ name: n })),
          })}`,
        );
      }
    }
    const [verb, flag] = args;
    if (verb === 'outdated' && flag === '--cask' && args[2] === '--greedy') {
      const asked = args.slice(4);
      return ok(
        JSON.stringify({
          formulae: [],
          casks: asked
            .filter((n) => state.outdated.has(n) || state.greedy.has(n))
            .map((n) => ({ name: n })),
        }),
      );
    }
    if (verb === 'install' && flag === '--formula') {
      state.formulae.set(name, { versions: ['1.0'], reason: 'direct' });
    } else if (verb === 'install' && flag === '--cask') {
      state.casks.set(name, ['1.0']);
    } else if (verb === 'tap') {
      state.taps.add(name.toLowerCase());
    } else if (verb === 'upgrade' && flag === '--formula') {
      state.formulae.get(name)!.versions = ['2.0'];
      state.outdated.delete(name);
    } else if (verb === 'upgrade' && flag === '--cask') {
      state.casks.set(name, ['2.0']);
      state.outdated.delete(name);
      state.greedy.delete(name);
    } else if (verb === 'uninstall' && flag === '--formula') {
      state.formulae.delete(name);
    } else if (verb === 'uninstall' && flag === '--cask') {
      state.casks.delete(name);
    } else if (verb === 'untap') {
      state.taps.delete(name);
    } else {
      throw new Error(`unscripted brew ${key}`);
    }
    return ok();
  };
  const home = makeScratchDirectory('packages');
  const executor = scriptedExecutor(home, {
    '/bin/sh': () => ok(`${state.located}\n`),
    [launcher]: brew,
    brew: () => {
      throw new Error('brew on PATH must never run');
    },
  });
  const formulas = new Map([[packageFormula.name, packageFormula as Formula]]);
  const previous = new Map<string, KeptThing>();
  const kept: string[] = [];
  let runs = 0;
  const run = async (inputs: PackageInputs) => {
    const [result] = await runOperations(
      {
        executor,
        formulas,
        backupDir: join(home, `backup-${runs++}`),
        secrets: [],
        previous,
        starting: async () => {},
        ended: ({ id }, _index, entry) => {
          kept.push(entry.kind);
          if (entry.kind === 'record') {
            previous.set(id, { ...entry, thing: id });
          } else if (entry.kind === 'retire') {
            previous.delete(id);
          }
        },
      },
      [operation(packageFormula, inputs)],
    );
    return result!;
  };
  const check = () => recheck(formulas, executor, [...previous.values()], { detailLength: 512 });
  /** The brew commands run since the last call, other than reads. */
  const writesSince = (() => {
    let seen = 0;
    return () => {
      const calls = executor.calls.slice(seen);
      seen = executor.calls.length;
      return calls
        .filter(([program]) => program === launcher)
        .map((call) => call.slice(1).join(' '))
        .filter((args) => !/^(list|tap$|outdated)/u.test(args));
    };
  })();
  return { state, executor, envs, run, check, previous, kept, writesSince };
}

const item = (fields: Partial<PackageItem> & { name: string }): PackageItem =>
  packageItem.parse({
    manager: 'brew',
    kind: 'formula',
    state: 'present',
    greedy: false,
    ...fields,
  });

const recorded = (m: ReturnType<typeof machine>) =>
  [...m.previous.values()].map((thing) => keptPackage(thing));

test('packages.item is a user formula named for the package key', () => {
  const op = operation(packageFormula, item({ name: 'Example/Tap/Tools' }));
  expect(op.id).toBe('packages.item:brew:formula:example/tap/tools');
  expect([packageFormula.name, packageFormula.version, packageFormula.privilege]).toEqual([
    'packages.item',
    2,
    'user',
  ]);
  expect(operation(packageFormula, { retire: true, item: item({ name: 'hello' }) }).id).toBe(
    'packages.item:brew:formula:hello',
  );
  const describe = (inputs: PackageInputs) => packageFormula.describe(inputs);
  expect(describe(item({ name: 'hello' }))).toBe('install brew formula hello');
  expect(describe(item({ kind: 'cask', name: 'firefox', version: 'latest' }))).toBe(
    'install or upgrade brew cask firefox',
  );
  expect(describe(item({ kind: 'tap', name: 'example/tap', state: 'absent' }))).toBe(
    'remove brew tap example/tap',
  );
  expect(describe({ retire: true, item: item({ name: 'hello' }) })).toBe(
    'retire the check of brew formula hello',
  );
  expect(() =>
    operation(packageFormula, { ...item({ name: 'hello' }), version: '1.0' } as never),
  ).toThrow();
});

test('a missing item is installed by its exact name, verified, and recorded as installed by handspike', async () => {
  const m = machine();
  for (const declared of [
    item({ name: 'hello' }),
    item({ kind: 'cask', name: 'example/tap/example-app' }),
    item({ kind: 'tap', name: 'example/tap' }),
  ]) {
    expect(await m.run(declared)).toMatchObject({ status: 'completed' });
  }
  expect(m.writesSince()).toEqual([
    'install --formula hello',
    'install --cask example/tap/example-app',
    'tap example/tap',
  ]);
  expect(recorded(m)).toEqual([
    { item: item({ name: 'hello' }), versions: ['1.0'], installedByHandspike: true },
    {
      item: item({ kind: 'cask', name: 'example/tap/example-app' }),
      versions: ['1.0'],
      installedByHandspike: true,
    },
    { item: item({ kind: 'tap', name: 'example/tap' }), versions: [], installedByHandspike: true },
  ]);
  // A second run changes nothing, and keeps the evidence of the install.
  expect(await m.run(item({ name: 'hello' }))).toMatchObject({ detail: 'already holds' });
  expect(m.writesSince()).toEqual([]);
  expect(recorded(m)[0]).toMatchObject({ installedByHandspike: true });
});

test('an installed item without a version is adopted as it is: never upgraded, reinstalled, or asked about updates', async () => {
  const m = machine();
  m.state.formulae.set('hello', { versions: ['0.9'], reason: 'dependency' });
  m.state.outdated.add('hello');
  expect(await m.run(item({ name: 'hello' }))).toMatchObject({
    status: 'completed',
    detail: 'already holds',
  });
  expect(m.writesSince()).toEqual([]);
  expect(m.envs.some(({ args }) => args.startsWith('outdated'))).toBe(false);
  expect(recorded(m)).toEqual([
    { item: item({ name: 'hello' }), versions: ['0.9'], installedByHandspike: false },
  ]);
});

test('latest upgrades only an item brew reports outdated, and an upgrade is not an install', async () => {
  const m = machine();
  m.state.formulae.set('example/tap/tools', { versions: ['1.0'], reason: 'direct' });
  m.state.formulae.set('hello', { versions: ['1.0'], reason: 'direct' });
  m.state.outdated.add('example/tap/tools');
  expect(await m.run(item({ name: 'hello', version: 'latest' }))).toMatchObject({
    detail: 'already holds',
  });
  expect(await m.run(item({ name: 'Example/Tap/Tools', version: 'latest' }))).toMatchObject({
    status: 'completed',
  });
  expect(m.writesSince()).toEqual(['upgrade --formula example/tap/tools']);
  expect(recorded(m)[1]).toEqual({
    item: item({ name: 'Example/Tap/Tools', version: 'latest' }),
    versions: ['2.0'],
    installedByHandspike: false,
  });
});

test('a cask is checked and upgraded greedily only when it opts in', async () => {
  const m = machine();
  m.state.casks.set('firefox', ['1.0']);
  m.state.greedy.add('firefox');
  expect(await m.run(item({ kind: 'cask', name: 'firefox', version: 'latest' }))).toMatchObject({
    detail: 'already holds',
  });
  expect(m.writesSince()).toEqual([]);
  expect(
    await m.run(item({ kind: 'cask', name: 'firefox', version: 'latest', greedy: true })),
  ).toMatchObject({ status: 'completed' });
  expect(m.writesSince()).toEqual(['upgrade --cask --greedy firefox']);
  // A greedy cask without latest never upgrades.
  m.state.greedy.add('firefox');
  expect(await m.run(item({ kind: 'cask', name: 'firefox', greedy: true }))).toMatchObject({
    detail: 'already holds',
  });
  expect(m.writesSince()).toEqual([]);
});

test('absent removes only an installed item, by its installed name, and retires its record', async () => {
  const m = machine();
  m.state.formulae.set('tree', { versions: ['2.1'], reason: 'direct' });
  m.state.taps.add('example/tap');
  m.state.formulae.set('example/tap/tools', { versions: ['1.0'], reason: 'direct' });
  expect(await m.run(item({ name: 'tree' }))).toMatchObject({ status: 'completed' });
  expect(m.previous.size).toBe(1);
  expect(await m.run(item({ name: 'tree', state: 'absent' }))).toMatchObject({
    status: 'completed',
  });
  expect(m.previous.size).toBe(0);
  // Absent for something not installed, or for a namesake of another tap's formula, does nothing.
  expect(await m.run(item({ name: 'missing', state: 'absent' }))).toMatchObject({
    detail: 'already holds',
  });
  expect(await m.run(item({ name: 'tools', state: 'absent' }))).toMatchObject({
    detail: 'already holds',
  });
  expect(await m.run(item({ kind: 'tap', name: 'Example/Tap', state: 'absent' }))).toMatchObject({
    status: 'completed',
  });
  expect(m.writesSince()).toEqual(['uninstall --formula tree', 'untap example/tap']);
  expect(m.state.formulae.has('example/tap/tools')).toBe(true);
});

test('a refused removal fails without brew output, and nothing else is removed', async () => {
  const m = machine();
  m.state.formulae.set('openssl@3', { versions: ['3.4.0'], reason: 'dependency' });
  m.state.fail.set('uninstall --formula openssl@3', failed());
  const result = await m.run(item({ name: 'openssl@3', state: 'absent' }));
  expect(result).toMatchObject({
    status: 'failed',
    detail: 'brew uninstall --formula openssl@3 exited with code 1',
  });
  expect(m.state.formulae.has('openssl@3')).toBe(true);
});

test('withdrawal retires the check without reading or changing anything', async () => {
  const m = machine();
  m.state.formulae.set('hello', { versions: ['1.0'], reason: 'direct' });
  await m.run(item({ name: 'hello' }));
  const calls = m.executor.calls.length;
  expect(await m.run({ retire: true, item: item({ name: 'hello' }) })).toMatchObject({
    status: 'completed',
  });
  expect(m.executor.calls.length).toBe(calls);
  expect(m.kept.at(-1)).toBe('retire');
  expect(m.previous.size).toBe(0);
  expect(m.state.formulae.has('hello')).toBe(true);
});

test('another tap’s formula of the same short name is refused, not installed or adopted', async () => {
  const m = machine();
  m.state.formulae.set('example/tap/tools', { versions: ['1.0'], reason: 'direct' });
  const result = await m.run(item({ name: 'tools' }));
  expect(result.status).toBe('failed');
  expect(result.detail).toContain('example/tap/tools');
  expect(m.writesSince()).toEqual([]);
});

test('an account that cannot write holds a change, but not a state that already holds', async () => {
  const m = machine();
  m.state.located = 'found 0 no other';
  m.state.formulae.set('hello', { versions: ['1.0'], reason: 'direct' });
  m.state.outdated.add('hello');
  expect(await m.run(item({ name: 'hello' }))).toMatchObject({ detail: 'already holds' });
  for (const declared of [
    item({ name: 'jq' }),
    item({ name: 'hello', version: 'latest' }),
    item({ name: 'hello', state: 'absent' }),
  ]) {
    const result = await m.run(declared);
    expect(result.status).toBe('failed');
    expect(result.detail).toContain('cannot write to Homebrew');
  }
  expect(m.writesSince()).toEqual([]);
  // The update check never refreshes Homebrew for an account that cannot write.
  const outdated = m.envs.filter(({ args }) => args.startsWith('outdated'));
  expect(outdated.map(({ env }) => env?.HOMEBREW_NO_AUTO_UPDATE)).toEqual(['1']);
});

test('without Homebrew a present item holds for setup, and an absent one already holds', async () => {
  const m = machine();
  m.state.located = 'none';
  const result = await m.run(item({ name: 'hello' }));
  expect(result.status).toBe('failed');
  expect(result.detail).toContain('Homebrew is not installed');
  expect(await m.run(item({ name: 'hello', state: 'absent' }))).toMatchObject({
    detail: 'already holds',
  });
  expect(m.executor.calls.every(([program]) => program === '/bin/sh')).toBe(true);
});

test('a failed listing or update check fails the item without native output, and changes nothing', async () => {
  for (const [command, answer] of [
    ['list --formula --versions', failed()],
    ['list --cask --full-name', undefined],
    ['outdated --json=v2', failed()],
  ] as const) {
    const m = machine();
    m.state.formulae.set('hello', { versions: ['1.0'], reason: 'direct' });
    m.state.fail.set(command, answer);
    const result = await m.run(item({ name: 'hello', version: 'latest' }));
    expect(result.status).toBe('failed');
    expect(result.detail).toContain('Homebrew');
    expect(result.detail).not.toMatch(/example\.com|tok3n/u);
    expect(m.writesSince()).toEqual([]);
  }
});

test('an install that fails is not recorded, and one that leaves nothing installed fails verification', async () => {
  const m = machine();
  m.state.fail.set('install --formula hello', failed());
  expect(await m.run(item({ name: 'hello' }))).toMatchObject({
    status: 'failed',
    detail: 'brew install --formula hello exited with code 1',
  });
  m.state.fail.set('install --formula hello', ok());
  expect((await m.run(item({ name: 'hello' }))).status).toBe('failed');
  expect(m.previous.size).toBe(0);
});

test('a recheck reads locally and offline: a hand removal or version change drifts, a newer release does not', async () => {
  const m = machine();
  await m.run(item({ name: 'hello', version: 'latest' }));
  await m.run(item({ kind: 'cask', name: 'firefox' }));
  m.writesSince();
  const before = m.envs.length;
  m.state.outdated.add('hello');
  expect((await m.check()).map((r) => r.outcome)).toEqual(['holds', 'holds']);
  m.state.formulae.get('hello')!.versions = ['3.0'];
  m.state.casks.delete('firefox');
  expect((await m.check()).map((r) => r.outcome)).toEqual(['drifted', 'drifted']);
  const reads = m.envs.slice(before);
  expect(reads.every(({ args }) => args.startsWith('list') || args === 'tap')).toBe(true);
  expect(reads.every(({ env }) => env?.HOMEBREW_NO_AUTO_UPDATE === '1')).toBe(true);
  expect(reads.every(({ env }) => env?.HOMEBREW_NO_INSTALL_FROM_API === '1')).toBe(true);
  expect(m.writesSince()).toEqual([]);
  // A recheck that cannot read is unchecked, never drift or a holding check.
  m.state.fail.set('tap', failed());
  expect((await m.check()).map((r) => [r.outcome, r.detail.includes('tok3n')])).toEqual([
    ['unchecked', false],
    ['unchecked', false],
  ]);
});

test('keptPackage reads only a packages.item record of the version held', () => {
  const recordedForm = {
    item: item({ name: 'hello' }),
    versions: ['1.0'],
    installedByHandspike: true,
  };
  const thing = (fields: Partial<KeptThing>): KeptThing => ({
    thing: 'packages.item:brew:formula:hello',
    formula: 'packages.item',
    formulaVersion: packageFormula.version,
    recorded: recordedForm,
    ...fields,
  });
  expect(keptPackage(thing({}))).toEqual(recordedForm);
  expect(keptPackage(thing({ formula: 'files.file' }))).toBeUndefined();
  expect(keptPackage(thing({ formulaVersion: 1 }))).toBeUndefined();
  expect(keptPackage(thing({ recorded: null, unchecked: 'lost' }))).toBeUndefined();
  expect(keptPackage(thing({ recorded: { ...recordedForm, extra: 1 } }))).toBeUndefined();
});

test('absence recognizes the repository prefix brew strips when listing a tap', async () => {
  const m = machine();
  m.state.taps.add('example/tools');
  const result = await m.run(
    item({ kind: 'tap', name: 'example/homebrew-tools', state: 'absent' }),
  );
  expect(result.status).toBe('completed');
  expect(m.writesSince()).toEqual(['untap example/tools']);
  expect(m.state.taps.size).toBe(0);
});

/** A Node with a scripted mise, and a runner of packages.item operations over it. */
function miseMachine() {
  const home = makeScratchDirectory('packages-mise');
  const mise = scriptedMise(home);
  const executor = scriptedExecutor(home, {
    '/bin/sh': mise.sh,
    mise: () => {
      throw new Error('mise on PATH must never run');
    },
  });
  const formulas = new Map([[packageFormula.name, packageFormula as Formula]]);
  const previous = new Map<string, KeptThing>();
  let runs = 0;
  const run = async (inputs: PackageInputs) => {
    const [result] = await runOperations(
      {
        executor,
        formulas,
        backupDir: join(home, `backup-${runs++}`),
        secrets: [],
        previous,
        starting: async () => {},
        ended: ({ id }, _index, entry) => {
          if (entry.kind === 'record') {
            previous.set(id, { ...entry, thing: id });
          } else if (entry.kind === 'retire') {
            previous.delete(id);
          }
        },
      },
      [operation(packageFormula, inputs)],
    );
    return result!;
  };
  const check = () => recheck(formulas, executor, [...previous.values()], { detailLength: 512 });
  return { ...mise, executor, run, check, previous };
}

const tool = (fields: Partial<MiseItem> & { name: string }): MiseItem =>
  miseItem.parse({ manager: 'mise', state: 'present', ...fields });

const kept = (m: ReturnType<typeof miseMachine>) =>
  [...m.previous.values()].map((thing) => keptPackage(thing));

test('a mise item is named by its tool name exactly as mise lists it', () => {
  expect(operation(packageFormula, tool({ name: 'npm:prettier' })).id).toBe(
    'packages.item:mise:npm:prettier',
  );
  expect(operation(packageFormula, tool({ name: 'github:Owner/Repo' })).id).toBe(
    'packages.item:mise:github:Owner/Repo',
  );
  expect(packageFormula.describe(tool({ name: 'node', version: '22' }))).toBe(
    'install mise node at 22',
  );
  expect(packageFormula.describe(tool({ name: 'node', version: 'latest' }))).toBe(
    'install or upgrade mise node',
  );
  expect(packageFormula.describe(tool({ name: 'node', state: 'absent' }))).toBe('remove mise node');
});

test('a missing tool is written into handspike.toml online, installed, and recorded as installed by handspike', async () => {
  const m = miseMachine();
  expect(await m.run(tool({ name: 'node', version: '22' }))).toMatchObject({
    status: 'completed',
  });
  expect(m.writesSince()).toEqual([
    `change use --pin --path ${m.handspikePath} node@22.0.0`,
    `change-offline use --fuzzy --path ${m.handspikePath} node@22`,
  ]);
  expect(kept(m)).toEqual([
    {
      item: tool({ name: 'node', version: '22' }),
      versions: ['22.0.0'],
      installedByHandspike: true,
    },
  ]);
  // A second run with the same declaration changes nothing.
  expect(await m.run(tool({ name: 'node', version: '22' }))).toMatchObject({
    detail: 'already holds',
  });
  expect(m.writesSince()).toEqual([]);
});

test('a tool declared by a registry alias fails, names the tool mise lists, and leaves no entry in handspike.toml', async () => {
  const m = miseMachine();
  m.state.aliases.set('nodejs', 'node');
  m.state.handspike.set('jq', 'latest');
  const result = await m.run(tool({ name: 'nodejs', version: '22' }));
  expect(result).toMatchObject({ status: 'failed' });
  expect(result.detail).toContain('mise lists nodejs as node; declare node');
  // The entry mise wrote under its own name is removed again; the install and other entries stay.
  expect([...m.state.handspike.keys()]).toEqual(['jq']);
  expect(m.state.installed.get('node')).toEqual(['22.0.0']);
  expect(kept(m)).toEqual([]);
});

test('an omitted version takes an installed tool under management offline, keeping its version', async () => {
  const m = miseMachine();
  m.state.installed.set('jq', ['1.7.1']);
  m.state.outdated.add('jq');
  expect(await m.run(tool({ name: 'jq' }))).toMatchObject({ status: 'completed' });
  expect(m.writesSince()).toEqual([`change-offline use --fuzzy --path ${m.handspikePath} jq`]);
  expect(m.state.handspike.get('jq')).toBe('latest');
  expect(kept(m)).toEqual([
    { item: tool({ name: 'jq' }), versions: ['1.7.1'], installedByHandspike: false },
  ]);
  // Without latest, an update is never asked about or installed.
  expect(await m.run(tool({ name: 'jq' }))).toMatchObject({ detail: 'already holds' });
  expect(m.state.runs.some((run) => run.startsWith('check'))).toBe(false);
});

test('an exact pin that an installed version meets never upgrades', async () => {
  const m = miseMachine();
  m.state.installed.set('node', ['22.4.1']);
  m.state.handspike.set('node', '22.4.1');
  m.state.outdated.add('node');
  expect(await m.run(tool({ name: 'node', version: '22.4.1' }))).toMatchObject({
    detail: 'already holds',
  });
  expect(m.writesSince()).toEqual([]);
});

test('latest upgrades only a tool mise reports outdated, online', async () => {
  const m = miseMachine();
  m.state.installed.set('jq', ['1.7.1']);
  m.state.handspike.set('jq', 'latest');
  expect(await m.run(tool({ name: 'jq', version: 'latest' }))).toMatchObject({
    detail: 'already holds',
  });
  m.state.outdated.add('jq');
  expect(await m.run(tool({ name: 'jq', version: 'latest' }))).toMatchObject({
    status: 'completed',
  });
  expect(m.state.installed.get('jq')).toContain('9.0.0');
  expect(m.state.handspike.get('jq')).toBe('latest');
});

test('a global file that outranks handspike.toml holds the item and is named, and nothing is written', async () => {
  const m = miseMachine();
  m.state.installed.set('node', ['20.1.0', '22.4.1']);
  m.state.handspike.set('node', '22');
  m.state.others.push({
    path: '.config/mise/config.toml',
    above: true,
    tools: new Map([['node', '20']]),
  });
  const result = await m.run(tool({ name: 'node', version: '22' }));
  expect(result.status).toBe('failed');
  expect(result.detail).toContain('~/.config/mise/config.toml asks for node');
  expect(m.writesSince()).toEqual([]);
});

test('a global file that handspike.toml outranks does not hold the item', async () => {
  const m = miseMachine();
  m.state.installed.set('node', ['20.1.0', '22.4.1']);
  m.state.others.push({
    path: '.config/mise/conf.d/aa.toml',
    above: false,
    tools: new Map([['node', '20']]),
  });
  expect(await m.run(tool({ name: 'node', version: '22' }))).toMatchObject({
    status: 'completed',
  });
  expect(m.state.handspike.get('node')).toBe('22');
});

test('absent removes the entry, then prunes what nothing needs, and retires the record', async () => {
  const m = miseMachine();
  m.state.installed.set('ripgrep', ['14.1.1']);
  await m.run(tool({ name: 'ripgrep' }));
  m.writesSince();
  expect(m.previous.size).toBe(1);
  expect(await m.run(tool({ name: 'ripgrep', state: 'absent' }))).toMatchObject({
    status: 'completed',
  });
  expect(m.writesSince()).toEqual([
    `change unuse --no-prune --path ${m.handspikePath} ripgrep`,
    'change prune --tools ripgrep',
  ]);
  expect(m.state.installed.has('ripgrep')).toBe(false);
  expect(m.previous.size).toBe(0);
  expect(await m.run(tool({ name: 'ripgrep', state: 'absent' }))).toMatchObject({
    detail: 'already holds',
  });
});

test('absent is held while another global file asks for the tool', async () => {
  const m = miseMachine();
  m.state.installed.set('ripgrep', ['14.1.1']);
  m.state.others.push({
    path: '.config/mise/conf.d/aa.toml',
    above: false,
    tools: new Map([['ripgrep', '14']]),
  });
  const result = await m.run(tool({ name: 'ripgrep', state: 'absent' }));
  expect(result.status).toBe('failed');
  expect(result.detail).toContain('~/.config/mise/conf.d/aa.toml asks for ripgrep');
  expect(m.writesSince()).toEqual([]);
});

test('an account that cannot write mise’s folders holds a change, but not a state that holds', async () => {
  const m = miseMachine();
  m.state.located = 'found 0 no';
  m.state.installed.set('jq', ['1.7.1']);
  m.state.handspike.set('jq', 'latest');
  expect(await m.run(tool({ name: 'jq' }))).toMatchObject({ detail: 'already holds' });
  const result = await m.run(tool({ name: 'node' }));
  expect(result.status).toBe('failed');
  expect(result.detail).toContain("cannot write mise's folders");
  expect(m.writesSince()).toEqual([]);
});

test('without mise in a known folder a present tool holds for setup, and an absent one holds', async () => {
  const m = miseMachine();
  m.state.located = 'none';
  const result = await m.run(tool({ name: 'node' }));
  expect(result.status).toBe('failed');
  expect(result.detail).toContain('mise is not installed');
  expect(await m.run(tool({ name: 'node', state: 'absent' }))).toMatchObject({
    detail: 'already holds',
  });
  expect(m.state.runs).toEqual([]);
});

test('a failed read or change of mise fails the item without mise output', async () => {
  const m = miseMachine();
  m.state.fail.set('config ls --json', failed());
  const read = await m.run(tool({ name: 'node' }));
  expect(read.status).toBe('failed');
  expect(read.detail).toMatch(/^.*mise/u);
  expect(read.detail).not.toMatch(/example\.com|tok3n/u);
  m.state.fail.delete('config ls --json');
  m.state.fail.set(`use --fuzzy --path ${m.handspikePath} node`, failed());
  expect(await m.run(tool({ name: 'node' }))).toMatchObject({
    status: 'failed',
    detail: `mise use --fuzzy --path ${m.handspikePath} node exited with code 1`,
  });
  expect(m.previous.size).toBe(0);
});

test('a recheck reads offline: an entry that leaves, an override, or an unmet range drifts; another version in the range does not', async () => {
  const m = miseMachine();
  await m.run(tool({ name: 'node', version: '22' }));
  m.state.runs.length = 0;
  m.state.outdated.add('node');
  expect((await m.check()).map((r) => r.outcome)).toEqual(['holds']);
  // Another installed version within the range.
  m.state.installed.set('node', ['22.0.0', '22.9.0']);
  expect((await m.check()).map((r) => r.outcome)).toEqual(['holds']);
  m.state.installed.set('node', ['20.1.0']);
  expect((await m.check()).map((r) => r.outcome)).toEqual(['drifted']);
  m.state.installed.set('node', ['22.9.0']);
  m.state.others.push({
    path: '.config/mise/config.override.toml',
    above: true,
    tools: new Map([['node', '22']]),
  });
  expect((await m.check()).map((r) => r.outcome)).toEqual(['drifted']);
  m.state.others = [];
  m.state.handspike.delete('node');
  expect((await m.check()).map((r) => r.outcome)).toEqual(['drifted']);
  expect(m.state.runs.every((run) => run.startsWith('read') || run.startsWith('change'))).toBe(
    true,
  );
  expect(m.state.runs.some((run) => run.startsWith('check'))).toBe(false);
});

test('withdrawal of a mise item retires its check and runs no mise', async () => {
  const m = miseMachine();
  m.state.installed.set('jq', ['1.7.1']);
  await m.run(tool({ name: 'jq' }));
  const before = m.state.runs.length;
  expect(await m.run({ retire: true, item: tool({ name: 'jq' }) })).toMatchObject({
    status: 'completed',
  });
  expect(m.state.runs.length).toBe(before);
  expect(m.previous.size).toBe(0);
  expect(m.state.handspike.get('jq')).toBe('latest');
});

/** A Debian Node with a scripted apt, and a runner of packages.item operations over it. */
function aptMachine() {
  const home = makeScratchDirectory('packages-apt');
  const apt = scriptedApt();
  const base = scriptedExecutor(home, apt.programs);
  const formulas = new Map([[packageFormula.name, packageFormula as Formula]]);
  const previous = new Map<string, KeptThing>();
  let runs = 0;
  /** Runs the operations as one run; `discovery` runs it as an unauthorized run of the Agent. */
  const runAll = async (all: PackageInputs[], discovery = false) =>
    runOperations(
      {
        executor: discovery ? discoveryExecutor(base) : base,
        formulas,
        backupDir: join(home, `backup-${runs++}`),
        secrets: [],
        previous,
        starting: async () => {},
        ended: ({ id }, _index, entry) => {
          if (entry.kind === 'record') {
            previous.set(id, { ...entry, thing: id });
          } else if (entry.kind === 'retire') {
            previous.delete(id);
          }
        },
      },
      all.map((inputs) => operation(packageFormula, inputs)),
    );
  const run = async (inputs: PackageInputs) => (await runAll([inputs]))[0]!;
  const check = () => recheck(formulas, base, [...previous.values()], { detailLength: 512 });
  return { ...apt, executor: base, run, runAll, check, previous };
}

const deb = (fields: Partial<AptItem> & { name: string }): AptItem =>
  aptItem.parse({ manager: 'apt', state: 'present', ...fields });

const keptApt = (m: ReturnType<typeof aptMachine>) =>
  [...m.previous.values()].map((thing) => keptPackage(thing));

test('an apt item is named by its package name as declared', () => {
  expect(operation(packageFormula, deb({ name: 'libc6:i386' })).id).toBe(
    'packages.item:apt:libc6:i386',
  );
  expect(packageFormula.describe(deb({ name: 'curl' }))).toBe('install apt curl');
  expect(packageFormula.describe(deb({ name: 'curl', version: 'latest' }))).toBe(
    'install or upgrade apt curl',
  );
  expect(packageFormula.describe(deb({ name: 'curl', state: 'absent' }))).toBe('remove apt curl');
  expect(packageFormula.describe({ retire: true, item: deb({ name: 'curl' }) })).toBe(
    'retire the check of apt curl',
  );
});

test('a missing package is installed after a refresh of the index, verified, and recorded as installed by handspike', async () => {
  const m = aptMachine();
  m.state.published.set('curl', '8.14.1-2+deb13u7');
  expect(await m.run(deb({ name: 'curl' }))).toMatchObject({ status: 'completed' });
  expect(m.changesSince()).toEqual([
    'apt-get update --error-on=any',
    'apt-get install --no-remove curl',
  ]);
  expect(keptApt(m)).toEqual([
    { item: deb({ name: 'curl' }), versions: ['8.14.1-2+deb13u7'], installedByHandspike: true },
  ]);
  expect(await m.run(deb({ name: 'curl' }))).toMatchObject({ detail: 'already holds' });
  expect(m.changesSince()).toEqual([]);
});

test('a run refreshes the index once, before its first install or upgrade, and a removal needs none', async () => {
  const m = aptMachine();
  m.install('openssl', '3.5.7-1~deb13u3');
  m.install('iperf3', '3.18-2+deb13u2');
  m.state.index.set('openssl', '3.5.10-1~deb13u1');
  m.state.published.set('curl', '8.14.1-2').set('libc6:i386', '2.41-12');
  const results = await m.runAll([
    deb({ name: 'iperf3', state: 'absent' }),
    deb({ name: 'curl' }),
    deb({ name: 'libc6:i386' }),
    deb({ name: 'openssl', version: 'latest' }),
  ]);
  expect(results.map((r) => r.status)).toEqual([
    'completed',
    'completed',
    'completed',
    'completed',
  ]);
  expect(m.changesSince()).toEqual([
    'apt-get remove iperf3',
    'apt-get update --error-on=any',
    'apt-get install --no-remove curl',
    'apt-get install --no-remove libc6:i386',
    'apt-get install --only-upgrade --no-remove openssl=3.5.10-1~deb13u1',
  ]);
  // The next run refreshes again.
  m.state.packages.delete('curl');
  await m.run(deb({ name: 'curl' }));
  expect(m.changesSince()).toEqual([
    'apt-get update --error-on=any',
    'apt-get install --no-remove curl',
  ]);
});

test('a failed refresh fails the install it was part of, and the run never refreshes again', async () => {
  const m = aptMachine();
  m.state.published.set('curl', '8.14.1-2').set('jq', '1.7.1-6');
  m.state.fail.set('sudo apt-get update --error-on=any', {
    code: 100,
    stdout: '',
    stderr: 'E: secret mirror',
  });
  const results = await m.runAll([deb({ name: 'curl' }), deb({ name: 'jq' })]);
  expect(results.map((r) => [r.status, r.detail])).toEqual([
    ['failed', 'apt-get update --error-on=any exited with code 100'],
    ['failed', 'apt-get update --error-on=any exited with code 100'],
  ]);
  expect(m.changesSince()).toEqual(['apt-get update --error-on=any']);
});

test('a declared name no package has fails its install, never installing what it matches as a pattern', async () => {
  const m = aptMachine();
  m.state.published.set('figlet', '2.2.5-3+b2').set('toilet', '0.3-3');
  expect(await m.run(deb({ name: 'fig.et' }))).toMatchObject({
    status: 'failed',
    detail: 'apt-get install --no-remove fig.et exited with code 100',
  });
  expect(m.state.packages.has('figlet')).toBe(false);
  expect(m.previous.size).toBe(0);
});

test('a refresh that cannot download a source fails the install it was part of', async () => {
  const m = aptMachine();
  m.state.published.set('curl', '8.14.1-2');
  m.state.unreachable = true;
  expect(await m.run(deb({ name: 'curl' }))).toMatchObject({
    status: 'failed',
    detail: 'apt-get update --error-on=any exited with code 100',
  });
  expect(m.state.packages.has('curl')).toBe(false);
});

test('an installed package without a version is adopted as it is, reading no index', async () => {
  const m = aptMachine();
  m.install('curl', '8.14.1-2+deb13u7');
  m.state.index.set('curl', '8.23.0-2');
  expect(await m.run(deb({ name: 'curl' }))).toMatchObject({ detail: 'already holds' });
  expect(m.changesSince()).toEqual([]);
  expect(m.state.runs.some((run) => run.startsWith('apt-cache'))).toBe(false);
  expect(keptApt(m)).toEqual([
    { item: deb({ name: 'curl' }), versions: ['8.14.1-2+deb13u7'], installedByHandspike: false },
  ]);
});

test('latest upgrades only a package the index offers a newer version of', async () => {
  const m = aptMachine();
  m.install('curl', '8.14.1-2+deb13u7');
  m.state.index.set('curl', '8.14.1-2+deb13u7');
  expect(await m.run(deb({ name: 'curl', version: 'latest' }))).toMatchObject({
    detail: 'already holds',
  });
  m.state.index.set('curl', '8.14.1-2+deb13u8');
  expect(await m.run(deb({ name: 'curl', version: 'latest' }))).toMatchObject({
    status: 'completed',
  });
  expect(m.changesSince()).toEqual([
    'apt-get update --error-on=any',
    'apt-get install --only-upgrade --no-remove curl=8.14.1-2+deb13u8',
  ]);
  expect(keptApt(m)[0]).toMatchObject({
    versions: ['8.14.1-2+deb13u8'],
    installedByHandspike: false,
  });
});

test('without an index, latest refreshes and upgrades rather than reading the package as current', async () => {
  const m = aptMachine();
  m.install('curl', '8.14.1-2+deb13u7');
  m.state.refreshed = null;
  m.state.published.set('curl', '8.14.1-2+deb13u8');
  expect(await m.run(deb({ name: 'curl', version: 'latest' }))).toMatchObject({
    status: 'completed',
  });
  expect(m.changesSince()).toEqual([
    'apt-get update --error-on=any',
    'apt-get install --only-upgrade --no-remove curl=8.14.1-2+deb13u8',
  ]);
  expect(m.state.packages.get('curl')?.version).toBe('8.14.1-2+deb13u8');
});

test('an install apt could only complete by removing another package fails, and nothing is recorded', async () => {
  const m = aptMachine();
  m.state.published.set('chrony', '4.6.1-3');
  m.state.conflicts.add('chrony');
  expect(await m.run(deb({ name: 'chrony' }))).toMatchObject({
    status: 'failed',
    detail: 'apt-get install --no-remove chrony exited with code 100',
  });
  expect(m.previous.size).toBe(0);
});

test('absent removes the package alone, keeping its configuration files, and retires the record', async () => {
  const m = aptMachine();
  m.state.published.set('iperf3', '3.18-2+deb13u2');
  await m.run(deb({ name: 'iperf3' }));
  m.changesSince();
  expect(await m.run(deb({ name: 'iperf3', state: 'absent' }))).toMatchObject({
    status: 'completed',
  });
  expect(m.changesSince()).toEqual(['apt-get remove iperf3']);
  expect(m.state.runs).toContain('apt-get -s remove iperf3');
  expect(m.state.packages.get('iperf3')?.status).toBe('config-files');
  expect(m.previous.size).toBe(0);
  // A package of which only configuration files remain is absent.
  expect(await m.run(deb({ name: 'iperf3', state: 'absent' }))).toMatchObject({
    detail: 'already holds',
  });
});

test('a removal that would take other packages with it fails without changing anything, naming them', async () => {
  const m = aptMachine();
  m.install('libcurl4t64', '8.14.1-2', { mark: 'auto' });
  m.install('curl', '8.14.1-2');
  m.state.dependents.set('libcurl4t64', ['curl']);
  expect(await m.run(deb({ name: 'libcurl4t64', state: 'absent' }))).toMatchObject({
    status: 'failed',
    detail: 'apt would also remove curl, so nothing was removed',
  });
  m.state.protectedPackages.add('curl');
  expect(await m.run(deb({ name: 'curl', state: 'absent' }))).toMatchObject({
    status: 'failed',
    detail: 'apt-get -s remove curl refused the removal, so nothing was removed',
  });
  expect(m.changesSince()).toEqual([]);
});

test('with apt configured to purge, a removal still sees what else it takes and keeps configuration files', async () => {
  const m = aptMachine();
  m.state.purge = true;
  m.install('libcurl4t64', '8.14.1-2', { mark: 'auto' });
  m.install('curl', '8.14.1-2');
  m.install('iperf3', '3.18-2+deb13u2');
  m.state.dependents.set('libcurl4t64', ['curl']);
  expect(await m.run(deb({ name: 'libcurl4t64', state: 'absent' }))).toMatchObject({
    status: 'failed',
    detail: 'apt would also remove curl, so nothing was removed',
  });
  expect(await m.run(deb({ name: 'iperf3', state: 'absent' }))).toMatchObject({
    status: 'completed',
  });
  expect(m.state.packages.get('iperf3')?.status).toBe('config-files');
  expect(m.state.packages.get('curl')?.status).toBe('installed');
});

test('a held package that needs a change fails naming the hold, and one that already holds is fine', async () => {
  const m = aptMachine();
  m.install('openssl', '3.5.7-1~deb13u3', { want: 'hold' });
  m.state.index.set('openssl', '3.5.10-1~deb13u1');
  expect(await m.run(deb({ name: 'openssl' }))).toMatchObject({ detail: 'already holds' });
  for (const declared of [
    deb({ name: 'openssl', version: 'latest' }),
    deb({ name: 'openssl', state: 'absent' }),
  ]) {
    expect(await m.run(declared)).toMatchObject({
      status: 'failed',
      detail: expect.stringContaining(
        'openssl is held by apt-mark hold, and Handspike never changes a hold; run sudo apt-mark unhold openssl',
      ),
    });
  }
  expect(m.changesSince()).toEqual([]);
});

test('a hold on a package dpkg lists as not installed holds its install, naming the hold', async () => {
  const m = aptMachine();
  m.install('openssl', '3.5.7-1~deb13u3', { status: 'config-files', want: 'hold' });
  m.state.index.set('openssl', '3.5.10-1~deb13u1');
  expect(await m.run(deb({ name: 'openssl' }))).toMatchObject({
    status: 'failed',
    detail: expect.stringContaining('openssl is held by apt-mark hold'),
  });
  // An absence it already meets needs no change, so the hold holds nothing.
  expect(await m.run(deb({ name: 'openssl', state: 'absent' }))).toMatchObject({
    detail: 'already holds',
  });
  expect(m.changesSince()).toEqual([]);
});

test('an interrupted dpkg fails every change, telling the operator to run dpkg --configure -a', async () => {
  const m = aptMachine();
  m.install('curl', '8.14.1-2');
  m.state.interrupted = true;
  m.state.published.set('jq', '1.7.1-6');
  expect(await m.run(deb({ name: 'curl' }))).toMatchObject({ detail: 'already holds' });
  for (const declared of [deb({ name: 'jq' }), deb({ name: 'curl', state: 'absent' })]) {
    expect(await m.run(declared)).toMatchObject({
      status: 'failed',
      detail: expect.stringContaining('sudo dpkg --configure -a'),
    });
  }
  expect(m.changesSince()).toEqual([]);
});

test('an unfinished package meets no declaration, and fails every apt change by name', async () => {
  const m = aptMachine();
  m.install('curl', '8.14.1-2');
  m.install('broken', '1.0-1', { status: 'half-configured' });
  m.state.published.set('jq', '1.7.1-6');
  expect(await m.run(deb({ name: 'curl' }))).toMatchObject({ detail: 'already holds' });
  for (const declared of [
    deb({ name: 'broken' }),
    deb({ name: 'broken', version: '1.0-1' }),
    deb({ name: 'jq' }),
    deb({ name: 'curl', state: 'absent' }),
  ]) {
    expect(await m.run(declared)).toMatchObject({
      status: 'failed',
      detail: expect.stringMatching(/broken 1\.0-1 \(half-configured\).*sudo dpkg --configure -a/u),
    });
  }
  expect(m.changesSince()).toEqual([]);
});

test('an absence removes the one unfinished package, but never one dpkg wants unpacked again or beside another', async () => {
  const m = aptMachine();
  const gone = deb({ name: 'broken', state: 'absent' });
  m.install('broken', '1.0-1', { reinstall: true, status: 'half-installed' });
  expect(await m.run(gone)).toMatchObject({
    status: 'failed',
    detail: expect.stringContaining('sudo apt-get install --reinstall broken=1.0-1'),
  });
  m.install('broken', '1.0-1', { status: 'unpacked' });
  m.install('other', '2', { status: 'unpacked' });
  expect(await m.run(gone)).toMatchObject({ status: 'failed' });
  expect(m.changesSince()).toEqual([]);
  m.install('other', '2');
  expect(await m.run(gone)).toMatchObject({ status: 'completed' });
  expect(m.changesSince()).toEqual(['apt-get remove broken']);
});

test('a removal that failed is tried again', async () => {
  const m = aptMachine();
  m.install('broken', '1.0-1', { status: 'half-installed', want: 'deinstall' });
  expect(await m.run(deb({ name: 'broken', state: 'absent' }))).toMatchObject({
    status: 'completed',
  });
  expect(m.changesSince()).toEqual(['apt-get remove broken']);
});

test('a removal is refused when apt would install or move a package that may not change', async () => {
  const m = aptMachine();
  m.install('mta-a', '1.0');
  m.state.index.set('mta-b', '1.0');
  m.state.replacements.set('mta-a', 'mta-b');
  const gone = deb({ name: 'mta-a', state: 'absent' });
  expect(await m.run({ ...gone, aptPeers: [{ name: 'mta-b' }] })).toMatchObject({
    status: 'failed',
    detail: expect.stringContaining('apt cannot remove mta-a: it would also install mta-b 1.0'),
  });
  expect(m.changesSince()).toEqual([]);
  expect(await m.run(gone)).toMatchObject({ status: 'completed' });
});

test('a package left unfinished between the check and the change stops the change', async () => {
  const m = aptMachine();
  m.state.published.set('jq', '1.7.1-6');
  m.install('curl', '8.14.1-2');
  m.state.onRefresh = () => m.install('broken', '1.0-1', { status: 'unpacked' });
  expect(await m.run(deb({ name: 'jq' }))).toMatchObject({
    status: 'failed',
    detail: expect.stringContaining('broken 1.0-1 (unpacked)'),
  });
  expect(m.changesSince()).toEqual(['apt-get update --error-on=any']);
});

test('a checked package that dpkg no longer lists as fully installed has drifted', async () => {
  const m = aptMachine();
  m.install('curl', '8.14.1-2');
  await m.run(deb({ name: 'curl' }));
  expect((await m.check())[0]?.outcome).toBe('holds');
  m.install('curl', '8.14.1-2', { status: 'half-configured' });
  expect((await m.check())[0]?.outcome).toBe('drifted');
});

test('without apt in /usr/bin a present item fails as apt not present, and an absent one holds', async () => {
  const m = aptMachine();
  m.state.present = false;
  expect(await m.run(deb({ name: 'curl' }))).toMatchObject({
    status: 'failed',
    detail: expect.stringContaining(
      'apt is not present: Handspike uses apt-get, apt-mark, apt-cache and dpkg-query from /usr/bin',
    ),
  });
  expect(await m.run(deb({ name: 'curl', state: 'absent' }))).toMatchObject({
    detail: 'already holds',
  });
  expect(m.changesSince()).toEqual([]);
});

test('a change sudo asks a password for, in a run without authorization, fails as needing sudo', async () => {
  const m = aptMachine();
  m.state.published.set('curl', '8.14.1-2');
  m.state.password = true;
  const [result] = await m.runAll([deb({ name: 'curl' })], true);
  expect(result).toMatchObject({ status: 'failed', reason: 'needs-sudo' });
  // A Node whose sudo rule grants apt-get without a password needs no authorization.
  m.state.password = false;
  const [granted] = await m.runAll([deb({ name: 'curl' })], true);
  expect(granted).toMatchObject({ status: 'completed' });
});

test('a recheck reads as the managed account: a removal drifts, a newer version does not, and a removal retires the check', async () => {
  const m = aptMachine();
  m.state.published.set('curl', '8.14.1-2');
  await m.run(deb({ name: 'curl' }));
  m.install('curl', '8.14.1-3');
  expect((await m.check()).map((r) => r.outcome)).toEqual(['holds']);
  m.state.packages.set('curl', { ...m.state.packages.get('curl')!, status: 'config-files' });
  expect((await m.check()).map((r) => r.outcome)).toEqual(['drifted']);
  m.install('curl', '8.14.1-3');
  await m.run(deb({ name: 'curl', state: 'absent' }));
  expect(m.previous.size).toBe(0);
  m.changesSince();
  expect(
    m.state.runs.filter((run) => run.startsWith('sudo') && run.includes('update')),
  ).toHaveLength(1);
});

test('withdrawal of an apt item retires its check and runs no apt', async () => {
  const m = aptMachine();
  m.install('curl', '8.14.1-2');
  await m.run(deb({ name: 'curl' }));
  const before = m.state.runs.length;
  expect(await m.run({ retire: true, item: deb({ name: 'curl' }) })).toMatchObject({
    status: 'completed',
  });
  expect(m.state.runs.length).toBe(before);
  expect(m.previous.size).toBe(0);
});

test('a Debian range upgrades to the preferred version, verifies and keeps it for local drift', async () => {
  const m = aptMachine();
  const declaration = deb({ name: 'example-tool', version: '>=18 <19' });
  m.install(declaration.name, '18.1');
  m.state.index.set(declaration.name, '18.2');
  expect(await m.run(declaration)).toMatchObject({ status: 'completed' });
  expect(m.changesSince()).toEqual([
    'apt-get update --error-on=any',
    'apt-get install --only-upgrade --no-remove example-tool=18.2',
  ]);
  expect(keptApt(m)[0]).toMatchObject({ item: declaration, versions: ['18.2'] });
  expect(await m.run(declaration)).toMatchObject({ detail: 'already holds' });
  m.state.index.set(declaration.name, '19');
  m.state.runs.length = 0;
  expect((await m.check())[0]?.outcome).toBe('holds');
  m.install(declaration.name, '19');
  expect((await m.check())[0]?.outcome).toBe('drifted');
  expect(m.state.runs.some((r) => r.startsWith('apt-cache'))).toBe(false);
});

test.each([false, true])(
  'an apt range stops a preferred major before install, including after refresh (installed %s)',
  async (installed) => {
    const m = aptMachine();
    const declaration = deb({ name: 'example-tool', version: '>=18 <19' });
    if (installed) {
      m.install(declaration.name, '18.1');
    }
    m.state.index.set(declaration.name, '18.2');
    m.state.published.set(declaration.name, '19');
    expect(await m.run(declaration)).toMatchObject({
      status: 'failed',
      detail: expect.stringContaining('19 is outside >=18 <19'),
    });
    expect(m.changesSince()).toEqual(['apt-get update --error-on=any']);
    expect(m.state.packages.get(declaration.name)?.version).toBe(installed ? '18.1' : undefined);
    expect(keptApt(m)).toEqual([]);
  },
);

test('a Debian pin names its exact target, holds against downgrade, and verifies the installed result', async () => {
  const m = aptMachine();
  const declaration = deb({ name: 'example-tool', version: '1:2.0-2~deb13' });
  m.install(declaration.name, '2:1.0');
  m.state.index.set(declaration.name, declaration.version!);
  expect(await m.run(declaration)).toMatchObject({
    status: 'failed',
    detail: expect.stringMatching(/downgrade/u),
  });
  expect(m.changesSince()).toEqual([]);
  m.install(declaration.name, '1:2.0-1');
  const command = 'sudo apt-get install --only-upgrade --no-remove example-tool=1:2.0-2~deb13';
  m.state.fail.set(command, { code: 0, stdout: '', stderr: '' });
  expect(await m.run(declaration)).toMatchObject({ status: 'failed' });
  expect(keptApt(m)).toEqual([]);
  m.state.fail.delete(command);
  expect(await m.run(declaration)).toMatchObject({ status: 'completed' });
  m.state.index.set(declaration.name, '2:1.0');
  expect(await m.run(declaration)).toMatchObject({ detail: 'already holds' });
  expect(m.state.packages.get(declaration.name)?.version).toBe(declaration.version);
});

test.each([
  ['22', '22.10.0', '22'],
  ['22.4', '22.4.2', '22.4'],
  ['>=22 <22.5', '22.4.2', '22.4.2'],
])(
  'mise upgrades %s within its range, keeping the selector and verifying the resolved tool',
  async (version, target, request) => {
    const m = miseMachine();
    m.state.installed.set('node', ['22.4.1']);
    m.state.handspike.set('node', version.startsWith('>') ? '22.4.1' : version);
    m.state.releases = ['22.4.1', '22.4.2', '22.10.0', '23.0.0'];
    const declaration = tool({ name: 'node', version, options: { minimumReleaseAge: '0s' } });
    expect(await m.run(declaration)).toMatchObject({ status: 'completed' });
    expect(m.state.installed.get('node')).toEqual(['22.4.1', target]);
    expect(m.state.handspike.get('node')).toBe(request);
    expect(kept(m)[0]).toMatchObject({ item: declaration, versions: ['22.4.1', target] });
    expect(await m.run(declaration)).toMatchObject({ detail: 'already holds' });
    m.state.runs.length = 0;
    expect((await m.check())[0]?.outcome).toBe('holds');
    expect(m.state.runs.every((run) => run.startsWith('read'))).toBe(true);
  },
);

test('release age excludes a new in-range target even when mise would install the exact version', async () => {
  const m = miseMachine();
  const declaration = tool({
    name: 'jq',
    version: '>=1.7 <1.8',
    options: { minimumReleaseAge: '7d' },
  });
  m.state.releases = ['1.7.1', '1.8.2'];
  m.state.fail.set('ls-remote --json --minimum-release-age 7d jq', {
    code: 0,
    stdout: '[{"version":"1.8.2"}]',
    stderr: '',
  });
  expect(await m.run(declaration)).toMatchObject({
    status: 'failed',
    detail: expect.stringContaining('age'),
  });
  expect(m.writesSince()).toEqual([]);
  expect(await m.run({ ...declaration, options: { minimumReleaseAge: '0s' } })).toMatchObject({
    status: 'completed',
  });
  expect(m.state.installed.get('jq')).toEqual(['1.7.1']);
});

test('failed mise discovery never authorizes a write or leaks the lookup error', async () => {
  const m = miseMachine();
  m.state.fail.set('ls-remote --json node', failed());
  const result = await m.run(tool({ name: 'node', version: '22' }));
  expect(result.status).toBe('failed');
  expect(result.detail).not.toContain('tok3n');
  expect(m.writesSince()).toEqual([]);
});

test('a literal installed short release must not shadow a newer patch, and a second apply keeps the range', async () => {
  const m = miseMachine();
  m.state.installed.set('jq', ['1.7']);
  m.state.handspike.set('jq', '1.7');
  m.state.releases = ['1.7', '1.7.1', '1.8.2'];
  const declaration = tool({ name: 'jq', version: '1.7' });
  expect(await m.run(declaration)).toMatchObject({ status: 'completed' });
  expect(m.state.handspike.get('jq')).toBe('1.7.1');
  expect(kept(m)[0]?.item).toEqual(declaration);
  expect(await m.run(declaration)).toMatchObject({ detail: 'already holds' });
});

test('an unknown preferred candidate after refresh cannot authorize an apt range install', async () => {
  const m = aptMachine();
  m.state.fail.set('apt-cache policy example-tool', {
    code: 0,
    stdout: String.raw`example-tool:\n  Installed: (none)\n  Candidate: (none)\n`,
    stderr: '',
  });
  expect(await m.run(deb({ name: 'example-tool', version: '>=18 <19' }))).toMatchObject({
    status: 'failed',
    detail: expect.stringContaining('candidate unknown'),
  });
  expect(m.changesSince()).toEqual(['apt-get update --error-on=any']);
});

test('a mise request that carries its own version cannot override a range in the tool name', () => {
  expect(
    miseItem.safeParse({ manager: 'mise', name: 'node@23', state: 'present', version: '22' })
      .success,
  ).toBe(false);
  expect(
    miseItem.safeParse({
      manager: 'mise',
      name: 'npm:@scope/tool',
      state: 'present',
      version: '22',
    }).success,
  ).toBe(true);
});

// From the disposable Mac's brew outdated --formula --json=v2. A listed item can be a rollback.
test.each([
  [['3.6.4'], '3.5.10'],
  [['3.4.0', '3.6.4_1'], '3.5.10'],
  [['3.6.4_2'], '3.6.4_1'],
] as const)(
  'a numeric Homebrew rollback from %j to %s invokes no upgrade',
  async (versions, candidate) => {
    const m = machine();
    const name = 'openssl@3';
    m.state.formulae.set(name, { versions: [...versions], reason: 'direct' });
    m.state.fail.set(
      'outdated --json=v2',
      ok(
        JSON.stringify({
          formulae: [
            {
              name,
              installed_versions: versions,
              current_version: candidate,
              pinned: false,
              pinned_version: null,
            },
          ],
          casks: [],
        }),
      ),
    );
    expect(await m.run(item({ name, version: 'latest' }))).toMatchObject({
      status: 'failed',
      detail: expect.stringContaining('downgrade'),
    });
    expect(m.writesSince()).toEqual([]);
    expect(m.state.formulae.get(name)?.versions).toEqual(versions);
  },
);

test('a formula revision bump with multiple kegs remains eligible within the named channel', async () => {
  const m = machine();
  const name = 'openssl@3';
  m.state.formulae.set(name, { versions: ['3.6.4_1', '3.5.10'], reason: 'direct' });
  m.state.fail.set(
    'outdated --json=v2',
    ok(
      JSON.stringify({
        formulae: [
          {
            name,
            installed_versions: ['3.6.4_1', '3.5.10'],
            current_version: '3.6.4_2',
            pinned: false,
          },
        ],
        casks: [],
      }),
    ),
  );
  m.state.fail.set('upgrade --formula openssl@3', failed(2));
  expect(await m.run(item({ name, version: 'latest' }))).toMatchObject({
    status: 'failed',
    detail: expect.stringContaining('exited with code 2'),
  });
  expect(m.writesSince()).toEqual(['upgrade --formula openssl@3']);
});

test('an unlisted pin cannot fall back to a mise prefix match', async () => {
  const m = miseMachine();
  m.state.releases = ['22.4.10', '22.5.0'];
  expect(await m.run(tool({ name: 'node', version: '22.4.1' }))).toMatchObject({
    status: 'failed',
  });
  expect(m.writesSince()).toEqual([]);
});

test('the native exact pin age exemption applies to an explicit pin', async () => {
  const m = miseMachine();
  m.state.releases = ['22.4.1', '23.0.0'];
  m.state.fail.set('ls-remote --json --minimum-release-age 7d node', ok('[]'));
  expect(
    await m.run(tool({ name: 'node', version: '22.4.1', options: { minimumReleaseAge: '7d' } })),
  ).toMatchObject({ status: 'completed' });
  expect(m.state.installed.get('node')).toEqual(['22.4.1']);
});

test.each(['22', 'latest'])(
  'restoring %s cannot select a younger installed project tool over the age-filtered target',
  async (version) => {
    const m = miseMachine();
    m.state.installed.set('node', ['22.4.1', '22.9.0']);
    m.state.handspike.set('node', '22.4.1');
    m.state.releases = ['22.4.1', '22.4.2', '22.9.0'];
    m.state.fail.set(
      'ls-remote --json --minimum-release-age 7d node',
      ok('[{"version":"22.4.2"}]'),
    );
    m.state.fail.set('latest --minimum-release-age 7d node', ok('22.4.2'));
    const declaration = tool({ name: 'node', version, options: { minimumReleaseAge: '7d' } });
    expect(await m.run(declaration)).toMatchObject({ status: 'completed' });
    expect(m.state.handspike.get('node')).toBe('22.4.2');
    expect(await m.run(declaration)).toMatchObject({ detail: 'already holds' });
  },
);

test.each([
  ['18.1.0', '18.1.0'],
  ['>=18 <19', '18.2.0'],
  ['18', '18'],
])(
  'a newer project installation leaves global mise adoption of %s available',
  async (version, request) => {
    const m = miseMachine();
    m.state.installed.set('node', ['18.1.0', '20.11.0']);
    m.state.releases = ['18.1.0', '18.2.0', '20.11.0', '22.0.0'];
    const declaration = tool({ name: 'node', version, options: { minimumReleaseAge: '0s' } });
    expect(await m.run(declaration)).toMatchObject({ status: 'completed' });
    expect(m.state.handspike.get('node')).toBe(request);
    expect(m.state.installed.get('node')).toContain('20.11.0');
    expect(await m.run(declaration)).toMatchObject({ detail: 'already holds' });
  },
);

test('mise adoption never activates a project release excluded by the global release age', async () => {
  const m = miseMachine();
  m.state.installed.set('jq', ['1.8.2']);
  m.state.releases = ['1.7.1', '1.8.2'];
  const lookup = 'latest --minimum-release-age 7d jq';
  const declaration = tool({ name: 'jq', version: 'latest', options: { minimumReleaseAge: '7d' } });
  m.state.fail.set(lookup, ok(''));
  expect(await m.run(declaration)).toMatchObject({
    status: 'failed',
    detail: expect.stringContaining('age'),
  });
  expect(m.writesSince()).toEqual([]);
  m.state.fail.set(lookup, ok('1.7.1'));
  expect(await m.run(declaration)).toMatchObject({ status: 'completed' });
  expect(m.state.handspike.get('jq')).toBe('1.7.1');
  expect(m.state.installed.get('jq')).toContain('1.8.2');
});

test.each([
  ['02.09.02.63,20261125120000', '02.09.02.62,20261124164959'],
  ['2.1,105', '2.1,99'],
])('a cask rollback from %s to %s is held before brew changes it', async (installed, candidate) => {
  const m = machine();
  const name = 'example@beta';
  m.state.casks.set(name, [installed]);
  m.state.fail.set(
    'outdated --json=v2',
    ok(
      JSON.stringify({
        formulae: [],
        casks: [{ name, installed_versions: [installed], current_version: candidate }],
      }),
    ),
  );
  expect(await m.run(item({ kind: 'cask', name, version: 'latest' }))).toMatchObject({
    status: 'failed',
    detail: expect.stringContaining('downgrade'),
  });
  expect(m.writesSince()).toEqual([]);
  expect(m.state.casks.get(name)).toEqual([installed]);
});

test('mise latest uses the native Java release with build metadata and respects its age', async () => {
  const m = miseMachine();
  const declaration = tool({
    name: 'java',
    version: 'latest',
    options: { minimumReleaseAge: '7d' },
  });
  m.state.releases = ['26.0.2+10', '27.0.1.1+4', '28.0.0+1'];
  m.state.fail.set('latest --minimum-release-age 7d java', ok('27.0.1.1+4\n'));
  expect(await m.run(declaration)).toMatchObject({ status: 'completed' });
  expect(m.state.installed.get('java')).toEqual(['27.0.1.1+4']);
  expect(await m.run(declaration)).toMatchObject({ detail: 'already holds' });
  expect((await m.check())[0]?.outcome).toBe('holds');
  expect(await m.run({ ...declaration, options: { minimumReleaseAge: '0s' } })).toMatchObject({
    status: 'completed',
  });
  expect(m.state.installed.get('java')).toEqual(['27.0.1.1+4', '28.0.0+1']);
});

test('mise latest cannot select a release from a failed lookup with a successful exit', async () => {
  const m = miseMachine();
  m.state.fail.set('latest --minimum-release-age 0s java', {
    code: 0,
    stdout: '27.0.1.1+4\n',
    stderr: 'mise WARN failed to fetch java\n',
  });
  expect(await m.run(tool({ name: 'java', version: 'latest' }))).toMatchObject({
    status: 'failed',
    detail: expect.stringContaining('inconclusive'),
  });
  expect(m.writesSince()).toEqual([]);
});

test('apt keeps peer pins in the actual solver request and refuses a conflicting dependency before writing', async () => {
  const m = aptMachine();
  m.install('example-cli', '18.1');
  m.install('libexample', '18.1', { mark: 'auto' });
  m.state.index.set('example-cli', '18.2');
  m.state.index.set('libexample', '19');
  const declaration = deb({ name: 'example-cli', version: '>=18 <19' });
  const input = { ...declaration, aptPins: ['libexample'] };
  const args = 'install --only-upgrade --no-remove example-cli=18.2 libexample=18.1';
  m.state.fail.set(`apt-get -s ${args}`, failed(100));
  expect(await m.run(input)).toMatchObject({
    status: 'failed',
    detail: expect.stringContaining('libexample'),
  });
  expect(m.changesSince()).toEqual(['apt-get update --error-on=any']);
  expect(m.state.packages.get('example-cli')?.version).toBe('18.1');
  m.state.fail.clear();
  expect(await m.run(input)).toMatchObject({ status: 'completed' });
  expect(m.changesSince()).toEqual(['apt-get update --error-on=any', `apt-get ${args}`]);
  expect(m.state.packages.get('libexample')).toMatchObject({ version: '18.1', mark: 'auto' });
  expect(keptApt(m)[0]?.item).toEqual(declaration);
});

test('an apply follows the range of a declared library its upgrade would move, and records only the declaration', async () => {
  const m = aptMachine();
  m.install('example-cli', '18.1');
  m.install('libexample', '18.1', { mark: 'auto' });
  m.state.index.set('example-cli', '18.2').set('libexample', '19');
  m.state.moves.set('example-cli=18.2', new Map([['libexample', '19']]));
  const declaration = deb({ name: 'example-cli', version: '>=18 <19' });
  const run = (within: string) =>
    m.run({ ...declaration, aptPeers: [{ name: 'libexample', within }] });
  expect(await run('>=18 <19')).toMatchObject({
    status: 'failed',
    detail: expect.stringContaining('libexample from 18.1 to 19, outside >=18 <19'),
  });
  expect(m.state.packages.get('example-cli')?.version).toBe('18.1');
  expect(await run('>=18 <20')).toMatchObject({ status: 'completed' });
  expect(m.state.packages.get('libexample')).toMatchObject({ version: '19', mark: 'auto' });
  expect(keptApt(m)[0]?.item).toEqual(declaration);
});
