import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { InvalidFleetFileError, loadFleet, parseFleetYaml, readHosts } from './repo.js';

function repo(files: Record<string, string>): string {
  const dir = makeScratchDirectory('repo');
  mkdirSync(join(dir, 'fleet', 'hosts'), { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

test('loadFleet applies host defaults', async () => {
  const dir = repo({
    'fleet/hosts/box.yaml': 'name: box\nos: debian\ntags: [server]\nssh: me@box\n',
  });
  const fleet = await loadFleet(dir);
  expect(fleet.hosts).toEqual([
    {
      name: 'box',
      os: 'debian',
      access: 'admin',
      lifecycle: 'long-lived',
      ssh: 'me@box',
      tags: ['server'],
      grants: [],
    },
  ]);
});

test('loadFleet reads the grants a host declares, and rejects a grant name the Hub does not know', async () => {
  const fleet = await loadFleet(
    repo({ 'fleet/hosts/box.yaml': 'name: box\nos: debian\ngrants: [apply]\n' }),
  );
  expect(fleet.hosts[0]?.grants).toEqual(['apply']);
  await expect(
    loadFleet(repo({ 'fleet/hosts/box.yaml': 'name: box\nos: debian\ngrants: [manage]\n' })),
  ).rejects.toThrow(InvalidFleetFileError);
});

test.each([
  ['fleet/hosts/box.yaml', 'name: box\nos: debian\nroles: []'],
  ['fleet/roles/server.yaml', 'name: server'],
  ['layers/role-server/files/item', 'text'],
])('refuses old configuration at %s and explains the migration', async (path, value) => {
  await expect(loadFleet(repo({ [path]: value }))).rejects.toThrow(
    /roles.*tags.*role-.*tag-.*Node/,
  );
});

test('loadFleet rejects a mismatched name and an unknown key', async () => {
  await expect(
    loadFleet(repo({ 'fleet/hosts/box.yaml': 'name: other\nos: debian\n' })),
  ).rejects.toThrow(/file is named "box"/);
  await expect(
    loadFleet(repo({ 'fleet/hosts/box.yaml': 'name: box\nos: debian\nsudo: true\n' })),
  ).rejects.toThrow(InvalidFleetFileError);
});

test('a linked role registry cannot silently drop its declarations', async () => {
  const dir = repo({ 'old/server.yaml': 'name: server' });
  symlinkSync(join(dir, 'old'), join(dir, 'fleet/roles'));
  await expect(loadFleet(dir)).rejects.toThrow(/fleet\/roles.*tags/);
});

test('a name keeps the spelling the file gives it, and a value keeps its type', () => {
  expect(parseFleetYaml("01: first\n'1': second\n1.0: third\n0x10: fourth\n")).toEqual({
    '01': 'first',
    '1': 'second',
    '1.0': 'third',
    '0x10': 'fourth',
  });
  expect(
    parseFleetYaml("number: 01\nquoted: '01'\nflag: true\nnothing: null\nlist: [1, '1']\n"),
  ).toEqual({ number: 1, quoted: '01', flag: true, nothing: null, list: [1, '1'] });
});

test.each([
  ['the same name twice, quoted once', "1: first\n'1': second\n"],
  ['a list as a name', '? [a]\n: first\n'],
  ['a map as a name', '? {a: 1}\n: first\n'],
  ['an alias as a name', 'a: &name b\n*name : first\n'],
])('refuses %s', (_, text) => {
  expect(() => parseFleetYaml(text)).toThrow(/keys must be (unique|strings)/);
});

test.each([
  ['an ordered map as the whole file', '!!omap\n- a: 1\n', '!!omap'],
  ['a set', 'a: !!set {x, y}\n', '!!set'],
  ['a set, spelled in full', 'a: !<tag:yaml.org,2002:set> {x}\n', '!!set'],
  ['a set, behind an anchor', 'a: &x !!set {p}\nb: *x\n', '!!set'],
  ['an ordered map deep in lists and tagged maps', 'a: !!map {b: [[!!omap [c: 1]]]}\n', '!!omap'],
  [
    'bytes, under a tag prefix',
    '%TAG !y! tag:yaml.org,2002:\n---\na: !y!binary aGk=\n',
    '!!binary',
  ],
  ['a date', 'a: !!timestamp 2026-01-31\n', '!!timestamp'],
  ['a merge key as a value', 'a: !!merge x\n', '!!merge'],
  ['a list of pairs', 'a: !!pairs [k: 1]\n', '!!pairs'],
  ['a list of pairs that hides a set', 'a: !!pairs\n- !!set {x}\n', '!!pairs'],
])('refuses %s, naming the tag', (_, text, tag) => {
  expect(() => parseFleetYaml(text)).toThrow(`the tag ${tag}`);
});

test('the advice for a list of pairs keeps the value of an entry that is a bare name', () => {
  // The reader gives `[a]` as `[{a: null}]` under the tag and as `['a']` without it.
  expect(() => parseFleetYaml('v: !!pairs [a, k: 1]\n')).toThrow(
    'Write each entry x that is not a map as {x: null}, then remove the tag.',
  );
  expect(parseFleetYaml('v: [{a: null}, k: 1]\n')).toEqual({ v: [{ a: null }, { k: 1 }] });
});

test('tags whose values the layers can merge keep them, and a plain date is text', () => {
  expect(
    parseFleetYaml(
      "s: !!str 1\nn: !!int 3\nf: !!float 1.5\nb: !!bool true\nz: !!null ''\nm: !!map {k: !!seq [1]}\nd: 2026-01-31\n",
    ),
  ).toEqual({
    s: '1',
    n: 3,
    f: 1.5,
    b: true,
    z: null,
    m: { k: [1] },
    d: '2026-01-31',
  });
});

test('refuses YAML 1.1, which reads the same text as other values, and takes YAML 1.2', () => {
  expect(() => parseFleetYaml('# shared\n%YAML 1.1\n---\nd: 2026-01-31\n')).toThrow('%YAML 1.1');
  expect(parseFleetYaml('%YAML 1.2\n---\nd: 2026-01-31\n')).toEqual({ d: '2026-01-31' });
  // Without the line `<<` is an ordinary key, so the message says what to do about it.
  expect(() => parseFleetYaml('%YAML 1.1\n---\nb: &b {k: 1}\nu: {<<: *b}\n')).toThrow('<<');
});

test('an empty name may be tagged as text and as nothing else', () => {
  expect(parseFleetYaml('!!str : first\n')).toEqual({ '': 'first' });
  for (const text of ['!custom : first\n', 'outer: [{!!int : first}]\n']) {
    expect(() => parseFleetYaml(text)).toThrow(/keys must be strings.*empty key/);
  }
});

test('readHosts gives every Node it can read, and the error of each file it cannot', async () => {
  const { errors, hosts } = await readHosts(
    repo({
      'fleet/hosts/node-a.yaml': 'name: node-a\nos: plan9\n',
      'fleet/hosts/node-b.yaml': 'name: node-b\nos: debian\n',
      'fleet/hosts/node-c.yaml': 'name: other\nos: debian\n',
    }),
  );
  expect(hosts.map(({ name }) => name)).toEqual(['node-b']);
  expect(errors.map(({ error, name }) => [name, error.message])).toEqual([
    ['node-a', expect.stringMatching(/^fleet\/hosts\/node-a\.yaml is invalid: os: /u)],
    [
      'node-c',
      'fleet/hosts/node-c.yaml is invalid: name is "other" but the file is named "node-c". Fix the file and run handspike again.',
    ],
  ]);
});
