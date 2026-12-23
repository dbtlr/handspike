import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test, vi } from 'vite-plus/test';

import { names } from '../executor/exchange.js';
import type { Executor } from '../executor/executor.js';
import { scriptedExecutor } from '../executor/scripted.js';
import { recheckOf, recordOf } from '../formula/drift-testing.js';
import { operation } from '../formula/formula.js';
import type { Operation } from '../formula/formula.js';
import { describeOperation, runOperations } from '../formula/run.js';
import { builtInFormulas } from './index.js';
import { ancestorConflict, sameValue, settingsKey } from './settings.js';
import type { SettingsInputs } from './settings.js';

const home = () => makeScratchDirectory('settings');

const set = (
  key: string[],
  value: SettingsInputs['value'],
  over: Partial<SettingsInputs> = {},
): Operation =>
  operation(settingsKey, { path: '~/.claude/settings.json', format: 'json', key, value, ...over });

function run(
  dir: string,
  ops: Operation[],
  secrets: string[] = [],
  wrap: (executor: Executor) => Executor = (e) => e,
) {
  const executor = scriptedExecutor(dir);
  return runOperations(
    {
      executor: wrap(executor),
      formulas: builtInFormulas,
      backupDir: join(dir, 'backups'),
      secrets,
      starting: async () => {},
    },
    ops,
  );
}

const settingsFile = (dir: string) => join(dir, '.claude/settings.json');
const seed = (dir: string, text: string, file = '.claude/settings.json') => {
  mkdirSync(join(dir, file, '..'), { recursive: true });
  writeFileSync(join(dir, file), text);
};

test('settings.key names its subject by the file and the key, and runs as the user', () => {
  const op = set(['env', 'MODE'], 'fast');
  expect(op.id).toBe('settings.key:["~/.claude/settings.json",["env","MODE"]]');
  expect([settingsKey.privilege, settingsKey.version]).toEqual(['user', 3]);
  expect(describeOperation(builtInFormulas, op)).toBe('set env.MODE in ~/.claude/settings.json');
});

test('several keys of one file are set together, creating tables and keeping every other key', async () => {
  const dir = home();
  seed(dir, '{"keep":{"me":1},"env":{"OLD":"x"}}\n');
  const results = await run(dir, [set(['env', 'MODE'], 'fast'), set(['a', 'b', 'c'], [1, 2])]);
  expect(results.map((r) => r.status)).toEqual(['completed', 'completed']);
  expect(JSON.parse(readFileSync(settingsFile(dir), 'utf8'))).toEqual({
    keep: { me: 1 },
    env: { OLD: 'x', MODE: 'fast' },
    a: { b: { c: [1, 2] } },
  });
  expect(readFileSync(settingsFile(dir), 'utf8')).toBe(
    `{"keep":{"me":1},"env":{"OLD":"x","MODE":"fast"},"a":{"b":{"c":[1,2]}}}\n`,
  );
  expect(readFileSync(join(dir, 'backups/home/.claude/settings.json'), 'utf8')).toBe(
    '{"keep":{"me":1},"env":{"OLD":"x"}}\n',
  );
});

test('a key that already holds its value completes with nothing written or backed up', async () => {
  const dir = home();
  const text = '{"env":{"MODE":"fast"}}';
  seed(dir, text);
  const [result] = await run(dir, [set(['env', 'MODE'], 'fast')]);
  expect([result?.status, result?.detail]).toEqual(['completed', 'already holds']);
  expect(readFileSync(settingsFile(dir), 'utf8')).toBe(text);
  expect(existsSync(join(dir, 'backups'))).toBe(false);
});

test('a missing file is created, with no backup, and a TOML file keeps its original assignments', async () => {
  const dir = home();
  const [created] = await run(dir, [set(['theme'], 'dark')]);
  expect(created?.status).toBe('completed');
  expect(JSON.parse(readFileSync(settingsFile(dir), 'utf8'))).toEqual({ theme: 'dark' });
  // A new file can hold a secret, so only the account reads it.
  expect(statSync(settingsFile(dir)).mode & 0o777).toBe(0o600);

  seed(dir, 'model = "a"\n[tui]\nx = 1\n', '.codex/config.toml');
  const [toml] = await run(dir, [
    set(['tui', 'notifications'], true, { path: '~/.codex/config.toml', format: 'toml' }),
  ]);
  expect(toml?.status).toBe('completed');
  expect(readFileSync(join(dir, '.codex/config.toml'), 'utf8')).toContain('notifications = true');
  expect(readFileSync(join(dir, '.codex/config.toml'), 'utf8')).toContain('model = "a"');
});

test('the file keeps its permission bits', async () => {
  const dir = home();
  seed(dir, '{}');
  chmodSync(settingsFile(dir), 0o640);
  await run(dir, [set(['a'], 1)]);
  expect(statSync(settingsFile(dir)).mode & 0o777).toBe(0o640);
});

test('a value written with ~/ matches the absolute path that apply wrote', async () => {
  const dir = home();
  seed(dir, '{}');
  const op = set(['worktree', 'root'], '~/work/trees');
  const [first] = await run(dir, [op]);
  expect(first?.status).toBe('completed');
  expect(JSON.parse(readFileSync(settingsFile(dir), 'utf8')).worktree.root).toBe(
    `${dir}/work/trees`,
  );
  // The next run finds the absolute path and the declared ~/ path the same.
  const [again] = await run(dir, [op]);
  expect([again?.status, again?.detail]).toEqual(['completed', 'already holds']);
});

test('a value under a secret-named key never reaches a description, a detail, or a finding', async () => {
  const dir = home();
  seed(dir, '{ not json');
  const op = set(['env', 'API_TOKEN'], 'example-token-value');
  expect(describeOperation(builtInFormulas, op)).not.toContain('example-token-value');
  expect(JSON.stringify(settingsKey.redact?.(op.inputs as SettingsInputs))).not.toContain(
    'example-token-value',
  );
  const [bad] = await run(dir, [op]);
  expect(JSON.stringify(bad)).not.toContain('example-token-value');

  seed(dir, '{"env":{"OTHER":"y"}}');
  const [ok] = await run(dir, [op]);
  expect(ok?.status).toBe('completed');
  expect(JSON.stringify(ok)).not.toContain('example-token-value');
  expect(readFileSync(settingsFile(dir), 'utf8')).toContain('example-token-value');
});

test('a key and its own ancestor in one file are found by ancestorConflict, and apply refuses them untouched', async () => {
  expect(ancestorConflict([['env'], ['env', 'MODE'], ['other']])).toEqual([
    ['env'],
    ['env', 'MODE'],
  ]);
  expect(ancestorConflict([['env', 'A'], ['env', 'B'], ['envy']])).toBeUndefined();
  expect(ancestorConflict([['a'], ['a']])).toBeUndefined();

  const dir = home();
  const text = '{"env":{"MODE":"slow"}}';
  seed(dir, text);
  const results = await run(dir, [set(['env'], { MODE: 'fast' }), set(['env', 'MODE'], 'fast')]);
  expect(results.map((r) => r.status)).toEqual(['failed', 'failed']);
  expect(readFileSync(settingsFile(dir), 'utf8')).toBe(text);
});

test('a key that could reach an object prototype is rejected', async () => {
  for (const name of ['__proto__', 'constructor', 'prototype']) {
    expect(() => set(['a', name], 1)).toThrow();
  }
  const dir = home();
  const [result] = await run(dir, [
    {
      id: 'settings.key:["~/.claude/settings.json",["__proto__"]]',
      formula: 'settings.key',
      formulaVersion: settingsKey.version,
      inputs: { path: '~/.claude/settings.json', format: 'json', key: ['__proto__'], value: 1 },
      requires: [],
    },
  ]);
  expect(result?.status).toBe('failed');
  expect(existsSync(settingsFile(dir))).toBe(false);
});

test('refuses a malformed document, non-object or non-file with a settings diagnostic', async () => {
  const dir = home();
  seed(dir, '{ "a": ');
  const [broken] = await run(dir, [set(['a'], 1)]);
  expect([broken?.status, broken?.detail]).toEqual([
    'failed',
    expect.stringContaining('cannot change this setting'),
  ]);
  expect(readFileSync(settingsFile(dir), 'utf8')).toBe('{ "a": ');

  seed(dir, '[1]');
  expect((await run(dir, [set(['a'], 1)]))[0]?.status).toBe('failed');
  expect(readFileSync(settingsFile(dir), 'utf8')).toBe('[1]');

  const linked = home();
  seed(linked, '{}', 'real.json');
  mkdirSync(join(linked, '.claude'), { recursive: true });
  symlinkSync(join(linked, 'real.json'), settingsFile(linked));
  expect((await run(linked, [set(['a'], 1)]))[0]?.status).toBe('failed');
  expect(readFileSync(join(linked, 'real.json'), 'utf8')).toBe('{}');
});

test('a scalar blocking the requested key is reported and left untouched', async () => {
  const dir = home();
  const text = '{"env":"none"}';
  seed(dir, text);
  const [result] = await run(dir, [set(['env', 'MODE'], 'fast')]);
  expect([result?.status, result?.detail]).toEqual([
    'failed',
    expect.stringMatching(/cannot change this setting.*"at":\["env"\]/),
  ]);
  expect(readFileSync(settingsFile(dir), 'utf8')).toBe(text);
});

test('a TOML date blocking the requested key is reported and left untouched', async () => {
  const dir = home();
  const text = 'when = 2026-01-01T00:00:00Z\n';
  seed(dir, text, '.codex/config.toml');
  const [result] = await run(dir, [
    set(['when', 'zone'], 'utc', { path: '~/.codex/config.toml', format: 'toml' }),
  ]);
  expect([result?.status, result?.detail]).toEqual([
    'failed',
    expect.stringMatching(/cannot change this setting.*"at":\["when"\]/),
  ]);
  expect(readFileSync(join(dir, '.codex/config.toml'), 'utf8')).toBe(text);
});

test('several keys of one file are written in one write', async () => {
  const dir = home();
  seed(dir, '{}');
  let writes = 0;
  const results = await run(dir, [set(['a'], 1), set(['b'], 2), set(['c', 'd'], 3)], [], (e) => ({
    ...e,
    guardedChange: async (...args) => {
      writes += 1;
      return e.guardedChange(...args);
    },
  }));
  expect(results.map((r) => r.status)).toEqual(['completed', 'completed', 'completed']);
  expect(writes).toBe(1);
});

test('a matching concurrent save fails just the keys in the refused write and keeps recovery detail', async () => {
  const dir = home();
  const file = settingsFile(dir);
  const original = '{"theme":"light"}';
  const concurrent = '{"theme":"dark","other":1,"size":4}';
  seed(dir, original);
  // One save lands just before the exchange, and the next just before it is taken back.
  const saves = ['{"other":2}', concurrent];
  const { exchange } = names;
  const spy = vi.spyOn(names, 'exchange').mockImplementation((staged, path) => {
    const save = path === file ? saves.shift() : undefined;
    if (save !== undefined) {
      writeFileSync(file, save);
    }
    exchange(staged, path);
  });
  onTestFinished(() => spy.mockRestore());
  const theme = set(['theme'], 'dark');
  const results = await run(dir, [
    theme,
    set(['other'], 3, { path: '~/other.json' }),
    set(['size'], 4),
    { ...set(['dependent'], true), requires: [theme.id] },
  ]);
  expect(results.map((r) => r.status)).toEqual(['failed', 'completed', 'failed', 'skipped']);
  expect(results[0]?.detail).toContain('plan again');
  expect(results[2]?.detail).toBe(results[0]?.detail);
  expect(results[1]?.detail).not.toContain('recovery path');
  const saved = /recovery path: ([^;]+)/.exec(results[0]!.detail)?.[1];
  expect(readFileSync(saved!, 'utf8')).toBe('{"other":2}');
  expect(readFileSync(file, 'utf8')).toBe(concurrent);
  expect(readFileSync(join(dir, 'backups/home/.claude/settings.json'), 'utf8')).toBe(original);
  expect(JSON.parse(readFileSync(join(dir, 'other.json'), 'utf8'))).toEqual({ other: 3 });
});

test.each(['bytes', 'mode'])(
  'the settings write guards the %s read to prepare the edit',
  async (kind) => {
    const dir = home();
    const file = settingsFile(dir);
    seed(dir, '{"theme":"light"}');
    chmodSync(file, 0o640);
    const [result] = await run(dir, [set(['theme'], 'dark')], [], (e) => ({
      ...e,
      guardedChange: async (...args) => {
        if (kind === 'bytes') {
          writeFileSync(file, '{"theme":"dark","other":1}');
        } else {
          chmodSync(file, 0o600);
        }
        return e.guardedChange(...args);
      },
    }));
    expect(result).toMatchObject({
      status: 'failed',
      detail: expect.stringContaining('plan again'),
    });
    expect(readFileSync(file, 'utf8')).toBe(
      kind === 'bytes' ? '{"theme":"dark","other":1}' : '{"theme":"light"}',
    );
    expect(statSync(file).mode & 0o777).toBe(kind === 'bytes' ? 0o640 : 0o600);
    expect(existsSync(join(dir, 'backups/home/.claude/settings.json'))).toBe(false);
  },
);

test('inherited names are absent keys and become own settings tables', async () => {
  const dir = home();
  seed(dir, '{"keep":1}');
  const [result] = await run(dir, [set(['toString', 'valueOf'], 2)]);
  expect(result?.status).toBe('completed');
  expect(JSON.parse(readFileSync(settingsFile(dir), 'utf8'))).toEqual({
    keep: 1,
    toString: { valueOf: 2 },
  });
});

test('a value that is or holds a table in a TOML file holds once written', async () => {
  const dir = home();
  seed(dir, 'model = "a"\n', '.codex/config.toml');
  const toml = { path: '~/.codex/config.toml', format: 'toml' } as const;
  const ops = [set(['empty'], {}, toml), set(['list'], [{ a: 1 }], toml)];
  expect((await run(dir, ops)).map((r) => r.status)).toEqual(['completed', 'completed']);
  expect((await run(dir, ops)).map((r) => r.detail)).toEqual(['already holds', 'already holds']);
});

test('one file that fails in a batch neither stops nor relabels the others', async () => {
  const dir = home();
  seed(dir, '{"a":0}');
  const results = await run(dir, [
    set(['a'], 1),
    set(['b'], [1, null], { path: '~/.codex/config.toml', format: 'toml' }),
    set(['c'], 1, { path: '~/.other.json' }),
  ]);
  expect(results.map((r) => r.status)).toEqual(['completed', 'failed', 'completed']);
  expect(JSON.parse(readFileSync(settingsFile(dir), 'utf8'))).toEqual({ a: 1 });
  expect(JSON.parse(readFileSync(join(dir, '.other.json'), 'utf8'))).toEqual({ c: 1 });
  // Each file's outcome, with its backup, is in the detail every item of the batch shares.
  expect(results[0]?.detail).toContain(
    'set a in ~/.claude/settings.json, kept every other key; backup in ~/backups/home/.claude/settings.json',
  );
  expect(results[1]?.detail).toContain('~/.codex/config.toml: arrays cannot contain null');
  expect(results[2]?.detail).toContain('set c in ~/.other.json');
});

test('a key and its ancestor in one batch are refused untouched, and another file is still written', async () => {
  const dir = home();
  const text = '{"env":{"MODE":"slow"}}';
  seed(dir, text);
  const results = await run(dir, [
    set(['env'], { MODE: 'fast' }),
    set(['x'], 1, { path: '~/.other.json' }),
    set(['env', 'MODE'], 'fast'),
  ]);
  expect(results.map((r) => r.status)).toEqual(['failed', 'completed', 'failed']);
  expect(readFileSync(settingsFile(dir), 'utf8')).toBe(text);
  expect(results[0]?.detail).toContain(
    'env and env.MODE, which lies inside it, are both set in one batch',
  );
});

test('equal as data tells dates apart, from each other and from an empty table', () => {
  expect(sameValue(new Date(0), new Date(0))).toBe(true);
  expect(sameValue(new Date(0), new Date(1e12))).toBe(false);
  expect(sameValue(new Date(0), {})).toBe(false);
  expect(sameValue({ b: 1, a: [1, { c: undefined }] }, { a: [1, {}], b: 1 })).toBe(true);
  expect(sameValue(undefined, null)).toBe(true);
});

test('a list of ~/ strings settles: the next run finds what apply wrote the same as declared', async () => {
  const dir = home();
  seed(dir, '{}');
  const op = set(['roots'], ['~/a', '~/b', 'keep/~/c']);
  expect((await run(dir, [op])).map((r) => r.status)).toEqual(['completed']);
  expect(JSON.parse(readFileSync(settingsFile(dir), 'utf8')).roots).toEqual([
    `${dir}/a`,
    `${dir}/b`,
    'keep/~/c',
  ]);
  const [again] = await run(dir, [op]);
  expect([again?.status, again?.detail]).toEqual(['completed', 'already holds']);
});

test('a value written in full and one written with ~/ are one value, inside lists and maps', () => {
  const nodeHome = '/home/user';
  const inputs = { path: '~/.x.json', format: 'json' as const, key: ['k'] };
  const holds = (value: unknown, live: unknown) =>
    settingsKey.check(
      { ...inputs, value: value as SettingsInputs['value'] },
      { present: true, value: live },
      nodeHome,
    );
  expect(holds(['/home/user/a'], ['~/a'])).toBe(true);
  expect(holds({ dir: '~/a' }, { dir: '/home/user/a' })).toBe(true);
  // Map keys are kept as written, so a key in full is not a key with ~/.
  expect(holds({ '/home/user/a': 1 }, { '~/a': 1 })).toBe(false);
  // Another folder, or another case, is another value.
  expect(holds('/home/other/a', '~/a')).toBe(false);
  expect(holds('/HOME/USER/a', '~/a')).toBe(false);
});

test('a ~/ value written for a home of / holds after the write', () => {
  // expandHome writes `~/a` as `//a` for a home of `/`, and the form writes it back as `~/a`.
  const inputs = { path: '~/.x.json', format: 'json' as const, key: ['k'], value: '~/a' };
  expect(settingsKey.check(inputs, { present: true, value: '//a' }, '/')).toBe(true);
});

// --- drift ---------------------------------------------------------------------------

test('settings.key keeps a secret value only as its fingerprint, and the re-check compares fingerprints', async () => {
  const dir = home();
  seed(dir, '{"env":{"API_TOKEN":"example-secret-value"}}\n');
  const inputs: SettingsInputs = {
    path: '~/.claude/settings.json',
    format: 'json',
    key: ['env', 'API_TOKEN'],
    value: 'example-secret-value',
  };
  const recorded = recordOf(settingsKey, inputs, { present: true, value: '' });
  expect(JSON.stringify(recorded)).not.toContain('example-secret-value');
  const executor = scriptedExecutor(dir);
  expect((await recheckOf(settingsKey, executor, recorded)).outcome).toBe('holds');
  seed(dir, '{"env":{"API_TOKEN":"example-other-value"}}\n');
  const drifted = await recheckOf(settingsKey, executor, recorded);
  expect(drifted.outcome).toBe('drifted');
  expect(drifted.detail).not.toContain('example-other-value');
});

test('settings.key: a plain value holds as written, and a hand change is drift', async () => {
  const dir = home();
  seed(dir, `{"dir":"${dir}/work","mode":"fast"}\n`);
  const executor = scriptedExecutor(dir);
  const of = (key: string, value: string) =>
    recordOf(
      settingsKey,
      { path: '~/.claude/settings.json', format: 'json', key: [key], value },
      { present: true, value },
    );
  // A `~/` value written in full holds.
  expect((await recheckOf(settingsKey, executor, of('dir', '~/work'))).outcome).toBe('holds');
  expect((await recheckOf(settingsKey, executor, of('mode', 'fast'))).outcome).toBe('holds');
  seed(dir, '{"mode":"slow"}\n');
  expect((await recheckOf(settingsKey, executor, of('mode', 'fast'))).outcome).toBe('drifted');
});

test('settings.key: a secret-named value written as a home path in full holds after its run', async () => {
  const dir = home();
  seed(dir, '{}\n');
  const executor = scriptedExecutor(dir);
  const kept: unknown[] = [];
  const results = await runOperations(
    {
      executor,
      formulas: builtInFormulas,
      backupDir: join(dir, 'backups'),
      secrets: [],
      starting: async () => {},
      ended: (_result, _index, k) => {
        kept.push(k);
      },
    },
    [set(['env', 'GOOGLE_APPLICATION_CREDENTIALS'], `${dir}/.config/gcloud/creds.json`)],
  );
  expect(results.map((r) => r.status)).toEqual(['completed']);
  const record = kept[0] as { kind: string; recorded: unknown };
  expect(record.kind).toBe('record');
  expect((await recheckOf(settingsKey, executor, record.recorded)).outcome).toBe('holds');
});
