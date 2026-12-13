import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import type { RunOptions, RunResult } from '../executor/executor.js';
import { scriptedExecutor } from '../executor/scripted.js';
import { recheck } from '../formula/drift.js';
import type { KeptThing } from '../formula/drift.js';
import { operation } from '../formula/formula.js';
import type { Formula } from '../formula/formula.js';
import { runOperations } from '../formula/run.js';
import { packageItem } from '../packages/schema.js';
import type { PackageItem } from '../packages/schema.js';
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
    1,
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
    formulaVersion: 1,
    recorded: recordedForm,
    ...fields,
  });
  expect(keptPackage(thing({}))).toEqual(recordedForm);
  expect(keptPackage(thing({ formula: 'files.file' }))).toBeUndefined();
  expect(keptPackage(thing({ formulaVersion: 2 }))).toBeUndefined();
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
