import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import type { RunResult } from '../executor/executor.js';
import { scriptedExecutor } from '../executor/scripted.js';
import { recheckOf, recordOf } from '../formula/drift-testing.js';
import { operation } from '../formula/formula.js';
import type { Operation } from '../formula/formula.js';
import { describeOperation, runOperations } from '../formula/run.js';
import { brewCask, brewFormula, brewTap, caskIs } from './brew.js';
import { builtInFormulas } from './index.js';

const home = () => makeScratchDirectory('brew');

type World = {
  /** Installed taps, with the remote brew reports. */
  taps: { name: string; remote: string | null }[];
  /** Installed formulae: `name` is the short name, `full` the full name of a tapped one. */
  formulae: { name: string; full?: string; onRequest?: boolean }[];
  /** Installed casks, by full token. */
  casks: string[];
  /** `brew outdated --formula`: what is behind, by full name. */
  outdated: { name: string; installed: string; current: string }[];
  /** The path each known cask installs its app to, which may or may not exist; null for a cask with no app, such as a font. */
  appOf: Record<string, string | null>;
  /** Casks whose `--adopt` brew refuses. */
  refuseAdopt: string[];
  /** Casks whose install fails, as a download that breaks does. */
  failInstall: string[];
  /** Formula names brew does not know: an install that names one fails before it installs any. */
  unknown: string[];
  /** The aliases of a formula, by its full name, which brew resolves to it. */
  aliases: Record<string, string[]>;
  /** The old names of a formula, or old tokens of a cask, by its full name or token. */
  renamed: Record<string, string[]>;
};

const world = (parts: Partial<World> = {}): World => ({
  taps: [],
  formulae: [],
  casks: [],
  outdated: [],
  appOf: {},
  refuseAdopt: [],
  failInstall: [],
  unknown: [],
  aliases: {},
  renamed: {},
  ...parts,
});

/** The tap a full name belongs to: its first two parts, or `official` for a short one. */
const tapOf = (full: string, official: string) =>
  full.includes('/') ? full.split('/').slice(0, 2).join('/') : official;

/**
 * A scripted brew after the JSON of the real one: `tap-info --json --installed`, which also lists
 * the official taps as not installed, `info --installed --json=v2` with each formula's `tap`,
 * `aliases`, and `oldnames` and each cask's `tap` and `old_tokens`, `outdated --formula --json=v2`,
 * and `info --cask --json=v2 <cask>` with its `{app: [...], target}` artifact. `tap`, `install`,
 * `upgrade`, and `install --cask` change the world as brew does, resolving an alias or old name to
 * the formula or cask it names.
 */
function brew(w: World) {
  const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });
  const fail = (stderr: string): RunResult => ({ code: 1, stdout: '', stderr });
  // brew resolves an official tap spelled out (`homebrew/core/jq`) to the short name, and a full
  // name in any letter case to its lower-case tap.
  const spelled = (name: string) =>
    name
      .replace(/^homebrew\/(core|cask)\//i, '')
      .replace(/^[^/]+\/[^/]+\//, (tap) => tap.toLowerCase());
  const resolve = (given: string) => {
    const name = spelled(given);
    return (
      Object.entries(w.aliases).find(([, names]) => names.includes(name))?.[0] ??
      Object.entries(w.renamed).find(([, names]) => names.includes(name))?.[0] ??
      name
    );
  };
  return (args: readonly string[]): RunResult => {
    const [command, ...rest] = args;
    if (command === 'tap-info') {
      const official = ['homebrew/cask', 'homebrew/core']
        .filter((name) => !w.taps.some((t) => t.name === name))
        .map((name) => ({ name, installed: false, official: true }));
      return ok(
        JSON.stringify([
          ...w.taps.map((t) => ({
            name: t.name,
            installed: true,
            official: t.name.startsWith('homebrew/'),
            remote: t.remote,
            custom_remote: t.remote !== null,
          })),
          ...official,
        ]),
      );
    }
    if (command === 'info' && args.includes('--installed')) {
      return ok(
        JSON.stringify({
          formulae: w.formulae.map((f) => ({
            name: f.name,
            full_name: f.full ?? f.name,
            tap: tapOf(f.full ?? f.name, 'homebrew/core'),
            aliases: w.aliases[f.full ?? f.name] ?? [],
            oldnames: w.renamed[f.full ?? f.name] ?? [],
            installed: [{ version: '1.0', installed_on_request: f.onRequest ?? true }],
          })),
          casks: w.casks.map((c) => ({
            token: c.split('/').at(-1),
            full_token: c,
            tap: tapOf(c, 'homebrew/cask'),
            old_tokens: w.renamed[c] ?? [],
            installed: '1.0',
          })),
        }),
      );
    }
    if (command === 'info' && args.includes('--cask')) {
      const cask = resolve(rest.at(-1)!);
      if (!(cask in w.appOf) && !w.casks.includes(cask)) {
        return fail(`Error: Cask '${cask}' is unavailable: No Cask with this name exists.`);
      }
      const target = w.appOf[cask];
      return ok(
        JSON.stringify({
          formulae: [],
          casks: [
            {
              token: cask,
              installed: w.casks.includes(cask) ? '1.0' : null,
              artifacts:
                target === null || target === undefined
                  ? [{ uninstall: [{ delete: '/x' }] }]
                  : [{ app: [`${cask}.app`], target }],
            },
          ],
        }),
      );
    }
    if (command === 'outdated') {
      return ok(
        JSON.stringify({
          formulae: w.outdated.map((o) => ({
            name: o.name,
            installed_versions: [o.installed],
            current_version: o.current,
          })),
          casks: [],
        }),
      );
    }
    if (command === 'tap') {
      const [name, url] = [rest[0]!, rest[1]];
      const [user, repo] = name.split('/');
      w.taps.push({ name, remote: url ?? `https://github.com/${user}/homebrew-${repo}` });
      return ok();
    }
    if (command === 'install' && rest[0] === '--cask') {
      const [, ...flags] = rest;
      const cask = resolve(flags.at(-1)!);
      if (flags.includes('--adopt') && w.refuseAdopt.includes(cask)) {
        return fail('Error: It seems there is already an App at the destination.');
      }
      if (w.failInstall.includes(cask)) {
        return fail(`Error: Download failed on Cask '${cask}' with message: timed out`);
      }
      w.casks.push(cask);
      return ok();
    }
    if (command === 'install') {
      const stranger = rest.find((name) => w.unknown.includes(name));
      if (stranger !== undefined) {
        return fail(`Error: No formulae or casks found for ${stranger}.`);
      }
      for (const name of rest.map(resolve)) {
        // Installing what is there as a dependency marks it requested, as brew does.
        const there = w.formulae.find((f) => (f.full ?? f.name) === name);
        if (there === undefined) {
          w.formulae.push(
            name.includes('/') ? { name: name.split('/').at(-1)!, full: name } : { name },
          );
        } else {
          there.onRequest = true;
        }
      }
      return ok();
    }
    if (command === 'upgrade') {
      const names = new Set(rest.map(resolve));
      w.outdated = w.outdated.filter((o) => !names.has(o.name));
      return ok();
    }
    return fail(`brew: unknown command ${command}`);
  };
}

/** Runs the operations against a brew that answers through `answer`. */
function runWith(dir: string, answer: (args: readonly string[]) => RunResult, ops: Operation[]) {
  const executor = scriptedExecutor(dir, { brew: answer });
  return {
    executor,
    results: runOperations(
      {
        executor,
        formulas: builtInFormulas,
        backupDir: join(dir, 'backups'),
        secrets: [],
        starting: async () => {},
      },
      ops,
    ),
  };
}

function run(dir: string, w: World, ops: Operation[]) {
  return runWith(dir, brew(w), ops);
}

const changes = (calls: string[][]) =>
  calls.filter(([, c]) => ['tap', 'install', 'upgrade'].includes(c ?? ''));

const tap = (name: string, url?: string) =>
  operation(brewTap, url === undefined ? { tap: name } : { tap: name, url });
const formula = (name: string) => operation(brewFormula, { name, latest: true });
const cask = (name: string) => operation(brewCask, { cask: name });

test('the brew formulas are user formulas named for their thing', () => {
  expect([tap('me/tools').id, formula('jq').id, cask('ghostty').id]).toEqual([
    'brew.tap:me/tools',
    'brew.formula:jq',
    'brew.cask:ghostty',
  ]);
  expect([brewTap, brewFormula, brewCask].map((f) => [f.privilege, f.version])).toEqual([
    ['user', 2],
    ['user', 3],
    ['user', 3],
  ]);
  expect(brewTap.describe({ tap: 'me/tools', url: 'https://example.com/tools.git' })).toBe(
    'brew tap me/tools https://example.com/tools.git',
  );
  expect(brewCask.describe({ cask: 'ghostty' })).toBe('brew install --cask ghostty');
});

test('a tap that is not installed is tapped, from its url when one is given', async () => {
  const w = world();
  const { executor, results } = run(home(), w, [
    tap('me/tools', 'https://example.com/tools.git'),
    tap('me/plain'),
  ]);
  expect((await results).map((r) => r.status)).toEqual(['completed', 'completed']);
  expect(changes(executor.calls)).toEqual([
    ['brew', 'tap', 'me/tools', 'https://example.com/tools.git'],
    ['brew', 'tap', 'me/plain'],
  ]);
});

test('a tap that is installed from the declared remote holds, whatever the spelling of the .git', async () => {
  const w = world({ taps: [{ name: 'me/tools', remote: 'https://example.com/tools' }] });
  const { executor, results } = run(home(), w, [tap('me/tools', 'https://example.com/tools.git')]);
  const [result] = await results;
  expect([result?.status, result?.detail]).toEqual(['completed', 'already holds']);
  expect(changes(executor.calls)).toEqual([]);
});

test('a tap installed from another remote than its url is an unknown shape, left untouched', async () => {
  const w = world({ taps: [{ name: 'me/tools', remote: 'https://elsewhere.example/tools.git' }] });
  const { executor, results } = run(home(), w, [tap('me/tools', 'https://example.com/tools.git')]);
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('https://elsewhere.example/tools.git');
  expect(changes(executor.calls)).toEqual([]);
});

test('a user or token in a tap remote is not part of the remote, and never reaches a detail', async () => {
  const same = world({
    taps: [{ name: 'me/tools', remote: 'https://user:example-live-token@example.com/tools.git' }],
  });
  const held = run(home(), same, [tap('me/tools', 'https://example.com/tools.git')]);
  expect((await held.results).map((r) => r.detail)).toEqual(['already holds']);
  const other = world({
    taps: [{ name: 'me/tools', remote: 'https://example-live-token@elsewhere.example/tools.git' }],
  });
  const refused = run(home(), other, [tap('me/tools', 'https://example.com/tools.git')]);
  const [result] = await refused.results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('https://elsewhere.example/tools.git');
  expect(JSON.stringify(result)).not.toContain('example-live-token');
});

test('a user or token in a declared tap URL never reaches a description or a detail', async () => {
  const url = 'https://user:example-live-token@example.com/tools.git';
  const op = tap('me/tools', url);
  expect(describeOperation(builtInFormulas, op)).toBe(
    'brew tap me/tools https://example.com/tools.git',
  );
  const { executor, results } = run(home(), world({}), [op]);
  const done = await results;
  // brew itself is handed the URL as declared.
  expect(changes(executor.calls)).toEqual([['brew', 'tap', 'me/tools', url]]);
  expect(JSON.stringify(done)).not.toContain('example-live-token');
  // git names the URL in its own shorter form when it fails, with the token and without the path.
  const w = world({});
  const answer = brew(w);
  for (const declared of [url, 'https://example-live-token@example.com/tools.git']) {
    const failing = runWith(
      home(),
      (args) =>
        args[0] === 'tap'
          ? {
              code: 1,
              stdout: '',
              stderr: `fatal: could not read Password for '${declared.replace('/tools.git', '')}': terminal prompts disabled\n`,
            }
          : answer(args),
      [tap('me/tools', declared)],
    );
    const [failed] = await failing.results;
    expect(failed?.status).toBe('failed');
    expect(failed?.detail).toContain('could not read Password');
    expect(JSON.stringify(failed)).not.toContain('example-live-token');
  }
});

test('a tap with no url holds for any installed remote', async () => {
  const w = world({ taps: [{ name: 'me/tools', remote: 'https://example.com/tools.git' }] });
  const [result] = await run(home(), w, [tap('me/tools')]).results;
  expect(result?.detail).toBe('already holds');
});

test('a brew that prints no tap list fails the tap with what it printed', async () => {
  const dir = home();
  const executor = scriptedExecutor(dir, {
    brew: () => ({ code: 0, stdout: 'not json', stderr: '' }),
  });
  const [result] = await runOperations(
    {
      executor,
      formulas: builtInFormulas,
      backupDir: join(dir, 'backups'),
      secrets: [],
      starting: async () => {},
    },
    [tap('me/tools')],
  );
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('not json');
});

test('a formula that is not installed is installed; one that is installed and current holds', async () => {
  const w = world({ formulae: [{ name: 'ripgrep' }] });
  const { executor, results } = run(home(), w, [formula('jq'), formula('ripgrep')]);
  const done = await results;
  expect(done.map((r) => [r.status, r.detail === 'already holds'])).toEqual([
    ['completed', false],
    ['completed', true],
  ]);
  expect(changes(executor.calls)).toEqual([['brew', 'install', 'jq']]);
});

test('a missing jq and an outdated ripgrep, ready together, run as one install and one upgrade', async () => {
  const w = world({
    formulae: [{ name: 'ripgrep' }, { name: 'fd' }],
    outdated: [
      { name: 'ripgrep', installed: '14.0', current: '14.1' },
      { name: 'fd', installed: '9.0', current: '10.0' },
    ],
  });
  const { executor, results } = run(home(), w, [
    formula('jq'),
    formula('ripgrep'),
    formula('bat'),
    formula('fd'),
  ]);
  expect((await results).map((r) => r.status)).toEqual([
    'completed',
    'completed',
    'completed',
    'completed',
  ]);
  expect(changes(executor.calls)).toEqual([
    ['brew', 'install', 'jq', 'bat'],
    ['brew', 'upgrade', 'ripgrep', 'fd'],
  ]);
  // One read of each for all four probes, and one more for all four verifies.
  expect(executor.calls.filter(([, c]) => c === 'info')).toHaveLength(2);
  expect(executor.calls.filter(([, c]) => c === 'outdated')).toHaveLength(2);
});

test('a formula that is not on request is not held, and a latest = false one ignores being outdated', async () => {
  const w = world({
    formulae: [{ name: 'libyaml', onRequest: false }, { name: 'ripgrep' }],
    outdated: [{ name: 'ripgrep', installed: '14.0', current: '14.1' }],
  });
  const pinned = operation(brewFormula, { name: 'ripgrep', latest: false });
  const { executor, results } = run(home(), w, [formula('libyaml'), pinned]);
  const done = await results;
  expect(done.map((r) => r.status)).toEqual(['completed', 'completed']);
  expect(done[1]?.detail).toBe('already holds');
  expect(changes(executor.calls)).toEqual([['brew', 'install', 'libyaml']]);
  expect(w.formulae.filter((f) => f.name === 'libyaml')).toHaveLength(1);
});

test('a formula from a tap is found by its full name, and is outdated by it too', async () => {
  const w = world({
    formulae: [{ name: 'tart', full: 'me/tools/tart' }],
    outdated: [{ name: 'me/tools/tart', installed: '1.0', current: '2.0' }],
  });
  const { executor, results } = run(home(), w, [formula('me/tools/tart')]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  expect(changes(executor.calls)).toEqual([['brew', 'upgrade', 'me/tools/tart']]);
});

test('a formula that its tap requires waits for the tap', async () => {
  const w = world();
  const ops = [
    { ...formula('me/tools/tart'), requires: ['brew.tap:me/tools'] },
    tap('me/tools', 'https://example.com/tools.git'),
  ];
  const { executor, results } = run(home(), w, ops);
  expect((await results).map((r) => r.status)).toEqual(['completed', 'completed']);
  expect(changes(executor.calls).map(([, c]) => c)).toEqual(['tap', 'install']);
});

test('a tap from another remote fails, and a formula from it that requires it is skipped', async () => {
  const w = world({ taps: [{ name: 'me/tools', remote: 'https://elsewhere.example/tools.git' }] });
  const { executor, results } = run(home(), w, [
    tap('me/tools', 'https://example.com/tools.git'),
    { ...formula('me/tools/tart'), requires: ['brew.tap:me/tools'] },
  ]);
  const done = await results;
  expect(done.map((r) => r.status)).toEqual(['failed', 'skipped']);
  expect(done[0]?.detail).toContain('https://elsewhere.example/tools.git');
  expect(done[0]?.detail).toContain('https://example.com/tools.git');
  expect(changes(executor.calls)).toEqual([]);
});

test('a cask that is not installed is installed, and one that is installed holds', async () => {
  const dir = home();
  const w = world({
    casks: ['font-inter'],
    appOf: { ghostty: join(dir, 'Applications/ghostty.app') },
  });
  const { executor, results } = run(dir, w, [cask('ghostty'), cask('font-inter')]);
  const done = await results;
  expect(done.map((r) => r.status)).toEqual(['completed', 'completed']);
  expect(done[1]?.detail).toBe('already holds');
  expect(changes(executor.calls)).toEqual([['brew', 'install', '--cask', 'ghostty']]);
});

test('a cask whose app is already there, by hand or from the App Store, is adopted', async () => {
  const dir = home();
  const app = join(dir, 'Applications/ghostty.app');
  mkdirSync(app, { recursive: true });
  const w = world({ appOf: { ghostty: app } });
  const { executor, results } = run(dir, w, [cask('ghostty')]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  expect(changes(executor.calls)).toEqual([['brew', 'install', '--cask', '--adopt', 'ghostty']]);
});

test('a failed adopt says the app was left as it is, and the next cask still installs', async () => {
  const dir = home();
  const app = join(dir, 'Applications/claude.app');
  mkdirSync(app, { recursive: true });
  const w = world({
    appOf: { claude: app, ghostty: join(dir, 'Applications/ghostty.app') },
    refuseAdopt: ['claude'],
  });
  const { results } = run(dir, w, [cask('claude'), cask('ghostty')]);
  const [first, second] = await results;
  expect(first?.status).toBe('failed');
  expect(first?.detail).toContain('left as it is');
  expect(first?.detail).toContain('already an App');
  expect(second?.status).toBe('completed');
});

test('a cask brew does not know fails with what brew said, and nothing is installed', async () => {
  const w = world();
  const { executor, results } = run(home(), w, [cask('no-such-cask')]);
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('No Cask with this name exists');
  expect(changes(executor.calls)).toEqual([]);
});

test('a cask with no app, such as a font, installs without adopting', async () => {
  const w = world({ appOf: { 'font-hack': null } });
  const { executor, results } = run(home(), w, [cask('font-hack')]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  expect(changes(executor.calls)).toEqual([['brew', 'install', '--cask', 'font-hack']]);
});

test('a formula declared by an alias or an old name holds when brew has it installed on request', async () => {
  const w = world({
    formulae: [{ name: 'gnupg' }, { name: 'pinentry-mac' }],
    aliases: { gnupg: ['gnupg@2.5', 'gpg', 'gpg2'] },
    renamed: { 'pinentry-mac': ['pinentry-mac-old'] },
  });
  const { executor, results } = run(home(), w, [formula('gpg'), formula('pinentry-mac-old')]);
  expect((await results).map((r) => r.detail)).toEqual(['already holds', 'already holds']);
  expect(changes(executor.calls)).toEqual([]);
});

test('a formula declared by an alias installs and then verifies', async () => {
  const w = world({ aliases: { gnupg: ['gpg'] } });
  const { executor, results } = run(home(), w, [formula('gpg')]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  expect(changes(executor.calls)).toEqual([['brew', 'install', 'gpg']]);
});

test('a formula declared by an alias is upgraded when the formula it names is behind', async () => {
  const w = world({
    formulae: [{ name: 'gnupg' }],
    aliases: { gnupg: ['gpg'] },
    outdated: [{ name: 'gnupg', installed: '2.4', current: '2.5' }],
  });
  const { executor, results } = run(home(), w, [formula('gpg')]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  expect(changes(executor.calls)).toEqual([['brew', 'upgrade', 'gpg']]);
});

test('another tap’s jq does not hold the core one: spelled out, the core formula installs, and the full name holds', async () => {
  const w = world({ formulae: [{ name: 'jq', full: 'me/tools/jq' }] });
  const { executor, results } = run(home(), w, [
    formula('homebrew/core/jq'),
    formula('me/tools/jq'),
  ]);
  const done = await results;
  expect(done.map((r) => [r.status, r.detail === 'already holds'])).toEqual([
    ['completed', false],
    ['completed', true],
  ]);
  expect(changes(executor.calls)).toEqual([['brew', 'install', 'homebrew/core/jq']]);
});

test('a core formula is not outdated by another tap’s formula of the same short name', async () => {
  const w = world({
    formulae: [{ name: 'jq', full: 'me/tools/jq' }, { name: 'jq' }],
    outdated: [{ name: 'me/tools/jq', installed: '1.0', current: '2.0' }],
  });
  const { executor, results } = run(home(), w, [formula('jq')]);
  expect((await results).map((r) => r.detail)).toEqual(['already holds']);
  expect(changes(executor.calls)).toEqual([]);
});

test('a cask declared by an old token holds when brew has it installed, and installs and verifies when not', async () => {
  const dir = home();
  const there = world({ casks: ['docker-desktop'], renamed: { 'docker-desktop': ['docker'] } });
  const held = run(dir, there, [cask('docker')]);
  expect((await held.results).map((r) => r.detail)).toEqual(['already holds']);
  expect(changes(held.executor.calls)).toEqual([]);

  const missing = world({
    renamed: { 'docker-desktop': ['docker'] },
    appOf: { 'docker-desktop': join(dir, 'Applications/Docker.app') },
  });
  const installed = run(dir, missing, [cask('docker')]);
  expect((await installed.results).map((r) => r.status)).toEqual(['completed']);
  expect(changes(installed.executor.calls)).toEqual([['brew', 'install', '--cask', 'docker']]);
});

test('another tap’s cask does not hold the official one: spelled out, the official cask installs, and the full token holds', async () => {
  const dir = home();
  const w = world({
    casks: ['me/tools/ghostty'],
    appOf: { ghostty: join(dir, 'Applications/ghostty.app') },
  });
  const { executor, results } = run(dir, w, [
    cask('homebrew/cask/ghostty'),
    cask('me/tools/ghostty'),
  ]);
  expect((await results).map((r) => [r.status, r.detail === 'already holds'])).toEqual([
    ['completed', false],
    ['completed', true],
  ]);
  expect(changes(executor.calls)).toEqual([['brew', 'install', '--cask', 'homebrew/cask/ghostty']]);
});

test('an official tap that brew lists as not installed is tapped', async () => {
  const w = world();
  const { executor, results } = run(home(), w, [tap('homebrew/cask')]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  expect(changes(executor.calls)).toEqual([['brew', 'tap', 'homebrew/cask']]);
});

test('a tap declared in another letter case is the tap brew installed', async () => {
  const w = world({ taps: [{ name: 'me/tools', remote: 'https://example.com/tools.git' }] });
  const [result] = await run(home(), w, [tap('Me/Tools', 'https://example.com/tools.git')]).results;
  expect(result?.detail).toBe('already holds');
});

test('a tap with no remote is an unknown shape when a url is declared, left untouched', async () => {
  const w = world({ taps: [{ name: 'me/tools', remote: null }] });
  const { executor, results } = run(home(), w, [tap('me/tools', 'https://example.com/tools.git')]);
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('no remote');
  expect(changes(executor.calls)).toEqual([]);
});

test('a cask whose app brew gives no target for is an unknown shape, and nothing is installed', async () => {
  const answer = brew(world());
  const { executor, results } = runWith(
    home(),
    (args) =>
      args[0] === 'info' && args.includes('--cask')
        ? {
            code: 0,
            stdout: JSON.stringify({
              formulae: [],
              casks: [{ token: 'odd', artifacts: [{ app: ['Odd.app'] }] }],
            }),
            stderr: '',
          }
        : answer(args),
    [cask('odd')],
  );
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('no target');
  expect(changes(executor.calls)).toEqual([]);
});

test('a failed install of a cask with no app in place is not reported as a refused adopt', async () => {
  const dir = home();
  const w = world({
    appOf: { ghostty: join(dir, 'Applications/ghostty.app') },
    failInstall: ['ghostty'],
  });
  const [result] = await run(dir, w, [cask('ghostty')]).results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('Download failed');
  expect(result?.detail).not.toContain('adopt');
});

test('a short name that an installed formula of another tap also answers to is refused, with the names to declare', async () => {
  const w = world({ formulae: [{ name: 'tart', full: 'me/tools/tart' }] });
  const { executor, results } = run(home(), w, [formula('tart')]);
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('homebrew/core/tart');
  expect(result?.detail).toContain('me/tools/tart');
  expect(changes(executor.calls)).toEqual([]);
});

test('a formula with homebrew/core spelled out is the core formula: it holds, and installs and verifies when missing', async () => {
  const held = run(
    home(),
    world({ formulae: [{ name: 'jq' }, { name: 'jq', full: 'me/tools/jq' }] }),
    [formula('homebrew/core/jq')],
  );
  expect((await held.results).map((r) => [r.status, r.detail])).toEqual([
    ['completed', 'already holds'],
  ]);
  const missing = run(home(), world({ formulae: [{ name: 'jq', full: 'me/tools/jq' }] }), [
    formula('homebrew/core/jq'),
  ]);
  expect((await missing.results).map((r) => r.status)).toEqual(['completed']);
  expect(changes(missing.executor.calls)).toEqual([['brew', 'install', 'homebrew/core/jq']]);
});

test('a full name in another letter case is the installed formula', async () => {
  const w = world({ formulae: [{ name: 'tart', full: 'me/tools/tart' }] });
  const { executor, results } = run(home(), w, [formula('Me/Tools/tart')]);
  expect((await results).map((r) => [r.status, r.detail])).toEqual([
    ['completed', 'already holds'],
  ]);
  expect(changes(executor.calls)).toEqual([]);
});

test('a short cask token that an installed cask of another tap also answers to is refused; homebrew/cask spelled out is the official one', async () => {
  const w = world({ casks: ['me/tools/app'], appOf: { app: null } });
  const refused = run(home(), w, [cask('app')]);
  const [result] = await refused.results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('homebrew/cask/app');
  expect(result?.detail).toContain('me/tools/app');
  expect(changes(refused.executor.calls)).toEqual([]);
  const official = run(home(), world({ casks: ['app'] }), [cask('homebrew/cask/app')]);
  expect((await official.results).map((r) => [r.status, r.detail])).toEqual([
    ['completed', 'already holds'],
  ]);
});

test('a tap whose remote differs from its url only by a trailing slash holds', async () => {
  const w = world({ taps: [{ name: 'me/tools', remote: 'https://example.com/tools/' }] });
  const { results } = run(home(), w, [tap('me/tools', 'https://example.com/tools')]);
  expect((await results).map((r) => [r.status, r.detail])).toEqual([
    ['completed', 'already holds'],
  ]);
});

test('text before the JSON brew prints is an unknown shape, not skipped', async () => {
  const answer = brew(world());
  const { results } = runWith(
    home(),
    (args) => {
      const result = answer(args);
      return args[0] === 'tap-info'
        ? { ...result, stdout: `==> Downloading Homebrew API data\n${result.stdout}` }
        : result;
    },
    [tap('me/tools')],
  );
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('did not print JSON');
});

test('a full token in another letter case is the installed cask', async () => {
  const w = world({ casks: ['me/tools/app'], appOf: { 'me/tools/app': null } });
  const { executor, results } = run(home(), w, [cask('Me/Tools/app')]);
  expect((await results).map((r) => [r.status, r.detail])).toEqual([
    ['completed', 'already holds'],
  ]);
  expect(changes(executor.calls)).toEqual([]);
});

test("another tap's full token is not the official cask of the same short token", async () => {
  const dir = home();
  const w = world({
    casks: ['app'],
    appOf: { app: join(dir, 'Applications/app.app'), 'me/tools/app': null },
  });
  const { executor, results } = run(dir, w, [cask('me/tools/app')]);
  await results;
  expect(changes(executor.calls)).toEqual([['brew', 'install', '--cask', 'me/tools/app']]);
});

test('one formula brew does not know fails only itself: the others of its batch are still installed', async () => {
  const w = world({ unknown: ['zz-no-such-formula'] });
  const { executor, results } = run(home(), w, [
    formula('jq'),
    formula('zz-no-such-formula'),
    formula('bat'),
  ]);
  const done = await results;
  expect(done.map((r) => [r.id, r.status])).toEqual([
    ['brew.formula:jq', 'completed'],
    ['brew.formula:zz-no-such-formula', 'failed'],
    ['brew.formula:bat', 'completed'],
  ]);
  // One batch first, as before; only when it fails is each formula installed on its own.
  expect(changes(executor.calls)).toEqual([
    ['brew', 'install', 'jq', 'zz-no-such-formula', 'bat'],
    ['brew', 'install', 'jq'],
    ['brew', 'install', 'zz-no-such-formula'],
    ['brew', 'install', 'bat'],
  ]);
});

test("in a batch that falls back to one install each, the formula that installed does not carry the failed one's error", async () => {
  const w = world({ unknown: ['zz-no-such-formula'] });
  const { results } = run(home(), w, [
    formula('jq'),
    formula('zz-no-such-formula'),
    formula('bat'),
  ]);
  const done = await results;
  const detail = (id: string) => done.find((r) => r.id === id)?.detail ?? '';
  expect(detail('brew.formula:jq')).not.toContain('zz-no-such-formula');
  expect(detail('brew.formula:bat')).not.toContain('No formulae or casks found');
  expect(detail('brew.formula:jq')).toContain('brew install jq');
  expect(detail('brew.formula:zz-no-such-formula')).toContain('No formulae or casks found');
});

test('a short official cask token matches in any letter case, as `brew info --cask Firefox` resolves it', () => {
  const firefox = { full_token: 'firefox', tap: 'homebrew/cask', old_tokens: ['ff-old'] };
  expect(caskIs('Firefox', firefox)).toBe(true);
  expect(caskIs('Homebrew/Cask/Firefox', firefox)).toBe(true);
  expect(caskIs('FF-Old', firefox)).toBe(true);
  expect(caskIs('chrome', firefox)).toBe(false);
  // A cask of another tap is never an official short token's match.
  expect(caskIs('Firefox', { ...firefox, tap: 'me/tools' })).toBe(false);
});

test('a tap url and its remote compare in the ~/ form, in full or with ~/ on either side', async () => {
  const dir = home();
  for (const [url, remote] of [
    ['~/taps/tools.git', `${dir}/taps/tools`],
    [`${dir}/taps/tools.git`, '~/taps/tools'],
  ] as const) {
    const w = world({ taps: [{ name: 'me/tools', remote }] });
    const { executor, results } = run(dir, w, [tap('me/tools', url)]);
    const [result] = await results;
    expect([result?.status, result?.detail]).toEqual(['completed', 'already holds']);
    expect(changes(executor.calls)).toEqual([]);
  }
});

test('a tap url with a user and token matches its installed remote for a home of /', async () => {
  // For a home of `/` the form rewrites `//`, so the user and token come off before it.
  const w = world({ taps: [{ name: 'me/tools', remote: 'https://github.com/me/homebrew-tools' }] });
  const url = 'https://user:token@github.com/me/homebrew-tools';
  const { executor, results } = run('/', w, [tap('me/tools', url)]);
  const [result] = await results;
  expect([result?.status, result?.detail]).toEqual(['completed', 'already holds']);
  expect(changes(executor.calls)).toEqual([]);
});

// --- drift (ADR-0032) ---------------------------------------------------------------------------

test('brew.formula keeps the formula installed, not its latest release', () => {
  expect(
    recordOf(brewFormula, { name: 'jq', latest: true }, { installed: true, outdated: false }),
  ).toEqual({ name: 'jq', latest: false });
});

test('brew.formula: a newer release is not drift, and `brew outdated` never runs', async () => {
  const w = world({
    formulae: [{ name: 'jq' }],
    outdated: [{ name: 'jq', installed: '1.0', current: '1.1' }],
  });
  const executor = scriptedExecutor(home(), { brew: brew(w) });
  const recorded = recordOf(
    brewFormula,
    { name: 'jq', latest: true },
    {
      installed: true,
      outdated: false,
    },
  );
  expect((await recheckOf(brewFormula, executor, recorded)).outcome).toBe('holds');
  expect(executor.calls.some((c) => c.includes('outdated'))).toBe(false);
});

test('brew.formula: a formula uninstalled by hand has drifted', async () => {
  const executor = scriptedExecutor(home(), { brew: brew(world()) });
  const recorded = recordOf(
    brewFormula,
    { name: 'jq', latest: false },
    {
      installed: true,
      outdated: false,
    },
  );
  expect((await recheckOf(brewFormula, executor, recorded)).outcome).toBe('drifted');
});

test('brew.cask: an installed cask holds and one uninstalled has drifted, read from what is installed alone', async () => {
  const w = world({ casks: ['firefox'], appOf: { firefox: '/Applications/Firefox.app' } });
  const executor = scriptedExecutor(home(), { brew: brew(w) });
  const recorded = recordOf(brewCask, { cask: 'firefox' }, { installed: true, appPresent: false });
  expect(recorded).toEqual({ cask: 'firefox' });
  expect((await recheckOf(brewCask, executor, recorded)).outcome).toBe('holds');
  w.casks = [];
  expect((await recheckOf(brewCask, executor, recorded)).outcome).toBe('drifted');
  expect(executor.calls.some((c) => c.includes('--cask'))).toBe(false);
});

test('brew.tap keeps its remote without the token it was given, and holds against it', async () => {
  const recorded = recordOf(
    brewTap,
    { tap: 'acme/tools', url: 'https://user:example-token-value@example.com/acme/tools.git' },
    { installed: true, remote: 'https://example.com/acme/tools.git' },
  );
  expect(recorded).toEqual({ tap: 'acme/tools', url: 'https://example.com/acme/tools.git' });
  const w = world({
    taps: [
      { name: 'acme/tools', remote: 'https://user:example-token-value@example.com/acme/tools.git' },
    ],
  });
  const executor = scriptedExecutor(home(), { brew: brew(w) });
  expect((await recheckOf(brewTap, executor, recorded)).outcome).toBe('holds');
  w.taps = [];
  expect((await recheckOf(brewTap, executor, recorded)).outcome).toBe('drifted');
});
