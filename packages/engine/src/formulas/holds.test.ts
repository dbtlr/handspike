import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { scriptedExecutor } from '../executor/scripted.js';
import type { KeptThing } from '../formula/drift.js';
import { recheck } from '../formula/drift.js';
import { operation } from '../formula/formula.js';
import { runOperations } from '../formula/run.js';
import type { DeclaredKey } from '../settings/schema.js';
import { builtInFormulas } from './index.js';
import { settingsKey } from './settings.js';

function shared(text: string, format: DeclaredKey['format'] = 'json') {
  const home = makeScratchDirectory('holds');
  const path = join(home, 'settings');
  const executor = scriptedExecutor(home);
  const write = (content: string) => writeFileSync(path, content);
  write(text);
  const previous = new Map<string, KeptThing>();
  let index = 0;
  const run = async (
    key: string[],
    hold: DeclaredKey['hold'] | 'withdraw',
    value: DeclaredKey['value'] = null,
  ) => {
    const location = { path: '~/settings', format, key };
    const op = operation(
      settingsKey,
      hold === 'withdraw' ? { ...location, withdraw: true } : { ...location, hold, value },
    );
    const [result] = await runOperations(
      {
        executor,
        formulas: builtInFormulas,
        backupDir: join(home, `backup-${index++}`),
        secrets: [],
        previous,
        starting: async () => {},
        ended: ({ id }, _index, kept) => {
          if (kept.kind === 'record') {
            previous.set(id, { ...kept, thing: id });
          }
          if (kept.kind === 'retire') {
            previous.delete(id);
          }
        },
      },
      [op],
    );
    return result!;
  };
  return {
    run,
    write,
    previous,
    read: () => readFileSync(path, 'utf8'),
    check: () => recheck(builtInFormulas, executor, [...previous.values()], { detailLength: 512 }),
  };
}

test('enforce corrects a value but withdrawal removes only unchanged additions', async () => {
  const file = shared('{"old":0, "same":1}');
  for (const key of ['old', 'same', 'added', 'changed']) {
    expect((await file.run([key], 'enforce', 1)).status).toBe('completed');
  }
  file.write(file.read().replace(/"changed"\s*:\s*1/, '"changed":2'));
  for (const key of ['old', 'same', 'added', 'changed']) {
    expect((await file.run([key], 'withdraw')).status).toBe('completed');
  }
  expect(JSON.parse(file.read())).toEqual({ old: 1, same: 1, changed: 2 });
  expect(file.previous.size).toBe(0);
});

test.each(['json', 'toml', 'yaml'] as const)(
  'withdraws a corrected %s addition unless another writer changed it again',
  async (format) => {
    const before = { json: '{"keep":1}\n', toml: 'keep = 1\n', yaml: 'keep: 1\n' }[format];
    const file = shared(before, format);
    const enforce = () => file.run(['theme'], 'enforce', 'dark');
    const correct = async () => {
      expect((await enforce()).status).toBe('completed');
      file.write(file.read().replace('dark', 'light'));
      expect((await enforce()).status).toBe('completed');
      expect(file.read()).toContain('dark');
    };
    await correct();
    expect((await file.run(['theme'], 'withdraw')).status).toBe('completed');
    expect(file.read()).toBe(before);

    await correct();
    const outside = file.read().replace('dark', 'blue');
    file.write(outside);
    expect((await file.run(['theme'], 'withdraw')).status).toBe('completed');
    expect(file.read()).toBe(outside);
  },
);

test('a missing default is set and a changed default holds without a rewrite or drift', async () => {
  const file = shared('{}');
  expect((await file.run(['x'], 'default', 'blue')).status).toBe('completed');
  expect(JSON.parse(file.read())).toEqual({ x: 'blue' });
  file.write('{"x":null}');
  expect(await file.check()).toMatchObject([{ outcome: 'holds' }]);
  expect((await file.run(['x'], 'default', 'blue')).detail).toBe('already holds');
  expect(file.read()).toBe('{"x":null}');
});

test('contain keeps local list items, never duplicates, and withdraws only new ones', async () => {
  const file = shared('{"plugins":["local"]}');
  expect((await file.run(['plugins'], 'contain', ['fleet'])).status).toBe('completed');
  expect(JSON.parse(file.read())).toEqual({ plugins: ['local', 'fleet'] });
  expect((await file.run(['plugins'], 'contain', ['local', 'fleet'])).detail).toBe('already holds');
  expect((await file.run(['plugins'], 'withdraw')).status).toBe('completed');
  expect(JSON.parse(file.read())).toEqual({ plugins: ['local'] });
});

test('withdrawal preserves a comment inside a contained TOML array member', async () => {
  const file = shared('[editor]\nshortcuts = [["ctrl+s"]]\n', 'toml');
  const key = ['editor', 'shortcuts'];
  expect((await file.run(key, 'contain', [['ctrl+k', 'ctrl+c']])).status).toBe('completed');
  const before =
    '[editor]\nshortcuts = [["ctrl+s"], [\n  "ctrl+k", # chord prefix\n  "ctrl+c"\n]]\n';
  file.write(before);
  const records = [...file.previous.values()];
  expect(await file.run(key, 'withdraw')).toMatchObject({
    status: 'failed',
    detail: expect.stringContaining('cannot replace a value containing comments'),
  });
  expect(file.read()).toBe(before);
  expect([...file.previous.values()]).toEqual(records);
});

test('map conflicts preserve outside entries, while a proven addition can change', async () => {
  const file = shared('{"settings":{"other":1,"match":1}}');
  const set = (value: DeclaredKey['value']) => file.run(['settings'], 'contain', value);
  expect(await set({ other: 2 })).toMatchObject({
    status: 'failed',
    detail: expect.stringContaining('conflict'),
  });
  expect((await set({ match: 1, added: 2 })).status).toBe('completed');
  expect((await set({ added: 3 })).status).toBe('completed');
  expect(JSON.parse(file.read())).toEqual({ settings: { other: 1, match: 1, added: 3 } });
  file.write('{"settings":{"other":1,"match":1,"added":4}}');
  expect(await set({ added: 5 })).toMatchObject({
    status: 'failed',
    detail: expect.stringContaining('conflict'),
  });
  expect((await file.run(['settings'], 'withdraw')).status).toBe('completed');
  expect(JSON.parse(file.read())).toEqual({ settings: { other: 1, match: 1, added: 4 } });
});

test('loss of evidence and a later matching probe cannot authorize removal', async () => {
  const file = shared('{}');
  expect((await file.run(['x'], 'enforce', 1)).status).toBe('completed');
  file.previous.clear();
  expect((await file.run(['x'], 'enforce', 1)).detail).toBe('already holds');
  expect((await file.run(['x'], 'withdraw')).status).toBe('completed');
  expect(JSON.parse(file.read())).toEqual({ x: 1 });
});

test.each(['toml', 'yaml'] as const)(
  '%s edits preserve comments, spacing and local list members',
  async (format) => {
    const toml = format === 'toml';
    const before = toml
      ? '# first\r\n[ui]\r\ntheme  =  "old" # note\r\nplugins = [ "local" ] # list\r\nother = 0xA\r\n'
      : '# first\r\nui:\r\n  theme:   "old" # note\r\n  plugins:\r\n    - local # list\r\n  other: 0xA\r\n';
    const file = shared(before, format);
    expect((await file.run(['ui', 'theme'], 'enforce', 'new')).status).toBe('completed');
    expect(file.read()).toBe(before.replace('"old"', '"new"'));
    expect((await file.run(['ui', 'plugins'], 'contain', ['fleet'])).status).toBe('completed');
    expect(file.read()).toContain('# list\r\n');
    expect(file.read()).toContain('local');
    expect((await file.run(['ui', 'plugins'], 'withdraw')).status).toBe('completed');
    expect(file.read()).toBe(before.replace('"old"', '"new"'));
  },
);

test('YAML and JSON duplicate keys are ambiguous, leaving every byte untouched', async () => {
  for (const format of ['json', 'yaml'] as const) {
    const text = '{"x":1,"x":2}';
    const file = shared(text, format);
    expect((await file.run(['x'], 'enforce', 3)).status).toBe('failed');
    expect(file.read()).toBe(text);
  }
});

test('JSON additions keep the indentation, line endings and spacing used by the other writer', async () => {
  const before = '{\r\n\t"local" : 1,\r\n\t"plugins" : [\r\n\t\t"local"\r\n\t]\r\n}\r\n';
  const file = shared(before);
  await file.run(['plugins'], 'contain', ['lint']);
  await file.run(['theme'], 'default', 'dark');
  expect(file.read()).toBe(
    '{\r\n\t"local" : 1,\r\n\t"plugins" : [\r\n\t\t"local",\r\n\t\t"lint"\r\n\t],\r\n\t"theme" : "dark"\r\n}\r\n',
  );
  await file.run(['theme'], 'withdraw');
  await file.run(['plugins'], 'withdraw');
  expect(file.read()).toBe(before);
});

test('a TOML date is not evidence of an empty map handspike added', async () => {
  const file = shared('', 'toml');
  expect((await file.run(['when'], 'enforce', {})).status).toBe('completed');
  file.write('when = 2026-01-01\n');
  expect(await file.check()).toMatchObject([{ outcome: 'drifted' }]);
  await file.run(['when'], 'withdraw');
  expect(file.read()).toBe('when = 2026-01-01\n');
});

test.each([
  ['yaml', 'settings: {local: true} # local\n'],
  ['toml', 'settings = { local = true } # local\n'],
  ['yaml', 'settings:\n  local: true # local\n'],
  ['toml', '[settings]\nlocal = true # local\n'],
] as const)('%s map edits round trip alongside other writers in %s', async (format, text) => {
  const file = shared(text, format);
  expect(
    (await file.run(['settings'], 'contain', { 'nested.name': { theme: 'blue' } })).status,
  ).toBe('completed');
  expect(
    (await file.run(['settings'], 'contain', { 'nested.name': { theme: 'red' } })).status,
  ).toBe('completed');
  expect(file.read()).toContain('red');
  expect((await file.run(['settings'], 'withdraw')).status).toBe('completed');
  expect(file.read()).toBe(text);
});

test.each(['toml', 'yaml', 'json'] as const)(
  '%s creates and withdraws nested settings with literal dots',
  async (format) => {
    const file = shared('', format);
    const key = ['nested.name', 'theme'];
    expect((await file.run(key, 'enforce', 'blue')).status).toBe('completed');
    expect((await file.run(key, 'enforce', 'blue')).detail).toBe('already holds');
    expect((await file.run(key, 'withdraw')).status).toBe('completed');
    expect(file.read()).not.toContain('blue');
  },
);

test('the YAML editor keeps a comment-only preamble', async () => {
  const file = shared('# the application owns the rest\n', 'yaml');
  expect((await file.run(['settings'], 'default', true)).status).toBe('completed');
  expect(file.read()).toContain('# the application owns the rest\n');
});

test('a YAML edit that would change a second value through an alias fails closed', async () => {
  const original = 'theme: &theme blue\nother: *theme\n';
  const file = shared(original, 'yaml');
  expect((await file.run(['theme'], 'enforce', 'red')).status).toBe('failed');
  expect(file.read()).toBe(original);
});

test('a YAML edit never drops an embedded comment from a block scalar', async () => {
  const original = 'theme: | # keep this\n  blue\nother: 1\n';
  const file = shared(original, 'yaml');
  await file.run(['theme'], 'enforce', 'red');
  expect(file.read()).toContain('# keep this');
});

test('a TOML null inside an enforced map cannot remove an existing sibling', async () => {
  const original = '[settings]\nother=1\n';
  const file = shared(original, 'toml');
  expect((await file.run(['settings', 'theme'], 'enforce', { v: null })).status).toBe('failed');
  expect(file.read()).toBe(original);
});

test('a removed list member and a removed map entry leave outside additions and later edits alone', async () => {
  const file = shared('{"list":["mine"],"map":{"match":1}}');
  await file.run(['map'], 'contain', { match: 1, changed: 2, added: 3 });
  await file.run(['list'], 'contain', ['one', 'two']);
  file.write('{"list":["mine","one","two","outside"],"map":{"match":1,"changed":4,"added":3}}');
  expect((await file.run(['map'], 'contain', {})).status).toBe('completed');
  expect((await file.run(['list'], 'contain', ['two'])).status).toBe('completed');
  expect(JSON.parse(file.read())).toEqual({
    list: ['mine', 'two', 'outside'],
    map: { match: 1, changed: 4 },
  });
  expect((await file.run(['list'], 'withdraw')).status).toBe('completed');
  expect(JSON.parse(file.read()).list).toEqual(['mine', 'outside']);
});

test('contain refuses the wrong collection type and never deletes an ambiguous duplicate', async () => {
  const file = shared('{"plugins":[]}');
  expect((await file.run(['plugins'], 'contain', { mode: 1 })).status).toBe('failed');
  expect(file.read()).toBe('{"plugins":[]}');
  await file.run(['plugins'], 'contain', ['fleet']);
  file.write('{"plugins":["fleet","fleet"]}');
  expect((await file.run(['plugins'], 'withdraw')).status).toBe('completed');
  expect(file.read()).toBe('{"plugins":["fleet","fleet"]}');
});

test.each([
  ['toml', '[ui]\ncolor  = "old" # theme\nsize = 4\n[other]\nmode = true\n'],
  ['yaml', 'ui:\n  color:   "old" # theme\n  size: 4\nother: true\n'],
  ['json', '{ "ui":  {"color": "old",  "size":4}, "other":true }\n'],
] as const)('enforcing a %s map touches only changed members', async (format, before) => {
  const file = shared(before, format);
  expect((await file.run(['ui'], 'enforce', { color: 'new', size: 4 })).status).toBe('completed');
  expect(file.read()).toBe(before.replace('"old"', '"new"'));
  await file.run(['ui'], 'withdraw');
  expect(file.read()).toBe(before.replace('"old"', '"new"'));
});

test('withdrawal cannot silently discard a comment added to an owned YAML map', async () => {
  const file = shared('{}', 'yaml');
  await file.run(['display'], 'enforce', { color: 'blue' });
  file.write('display: # preserve this\n  color: blue\nother: 1\n');
  await file.run(['display'], 'withdraw');
  expect(file.read()).toContain('# preserve this');
});

test('unrelated members of a contained list cannot change the drift detail', async () => {
  const file = shared('{"plugins":[]}');
  await file.run(['plugins'], 'contain', ['format']);
  file.write('{"plugins":["local"]}');
  const drift = await file.check();
  expect(drift).toMatchObject([{ outcome: 'drifted' }]);
  file.write('{"plugins":["different"]}');
  expect(await file.check()).toEqual(drift);
});
