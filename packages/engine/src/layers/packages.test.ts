import { expect, test } from 'vite-plus/test';

import { composePackages, packageDocument } from './packages.js';
import type { Origin } from './values.js';

const brew = { check: 'brew-is-current', apply: 'brew update' };

test('a setup replacement becomes a complete named script step with script defaults', () => {
  const doc = packageDocument.parse({
    setup: { homebrew: { ...brew, elevation: 'root', checkAs: 'user', changeTimeoutSeconds: 900 } },
  });
  expect(doc.setup).toEqual({
    homebrew: {
      name: 'packages.homebrew',
      state: 'present',
      elevation: 'root',
      checkAs: 'user',
      check: 'brew-is-current',
      apply: 'brew update',
      checkTimeoutSeconds: 30,
      changeTimeoutSeconds: 900,
      inputs: {},
      outputs: [],
    },
  });
});

test.each([
  ['an unknown setup step', { other: brew }],
  ['a missing apply', { xcode: { check: 'exit 0' } }],
  ['an empty check', { xcode: { check: ' ', apply: 'true' } }],
  ['a user check without root', { xcode: { ...brew, checkAs: 'user' } }],
  ['a zero timeout', { xcode: { ...brew, checkTimeoutSeconds: 0 } }],
  ['environment inputs', { xcode: { ...brew, inputs: { A: 'b' } } }],
  ['outputs', { xcode: { ...brew, outputs: ['a'] } }],
  ['a removal', { xcode: { ...brew, state: 'absent', down: 'true' } }],
  ['inventory checks', { xcode: { ...brew, needsFacts: ['git'] } }],
])('a setup with %s is invalid', (_name, setup) => {
  expect(packageDocument.safeParse({ setup }).success).toBe(false);
});

const doc = (yaml: unknown) => packageDocument.parse(yaml);

test('a narrower scope replaces a setup step as a unit and settles a peer conflict', () => {
  const origins: Origin[] = [];
  const tags = [
    { scope: 'base', value: doc({ setup: { xcode: { ...brew, elevation: 'sudo' } } }) },
    { scope: 'tag-dev', value: doc({ setup: { homebrew: brew } }) },
    { scope: 'tag-server', value: doc({ setup: { homebrew: { ...brew, apply: 'other' } } }) },
  ];
  expect(() => composePackages(tags, [])).toThrow(/conflicting declarations/);
  const settled = composePackages(
    [
      ...tags,
      { scope: 'host-node-a', value: doc({ setup: { xcode: { ...brew }, homebrew: brew } }) },
    ],
    origins,
  );
  expect(settled.setup.xcode?.elevation).toBeUndefined();
  expect(settled.setup.homebrew?.apply).toBe('brew update');
  expect(origins).toContainEqual({
    path: ['packages', 'setup', 'homebrew'],
    scopes: ['host-node-a'],
  });
});

test('without replacements the setup keeps the defaults', () => {
  expect(composePackages([{ scope: 'base', value: doc({}) }], []).setup).toEqual({});
});

test('one file declares items of both managers, each keyed by its manager', () => {
  const parsed = doc({
    items: [
      { manager: 'brew', name: 'hello' },
      { manager: 'mise', name: 'node', version: '22' },
      { manager: 'mise', name: 'npm:prettier', version: 'latest' },
      { manager: 'mise', name: 'ripgrep', state: 'absent' },
      { manager: 'mise', name: 'temurin', version: 'prefix:21' },
    ],
  });
  expect(parsed.items).toEqual([
    { manager: 'brew', kind: 'formula', name: 'hello', state: 'present', greedy: false },
    { manager: 'mise', name: 'node', state: 'present', version: '22' },
    { manager: 'mise', name: 'npm:prettier', state: 'present', version: 'latest' },
    { manager: 'mise', name: 'ripgrep', state: 'absent' },
    { manager: 'mise', name: 'temurin', state: 'present', version: 'prefix:21' },
  ]);
});

test('a mise tool and a Homebrew formula of the same name are different items', () => {
  const parsed = doc({
    items: [
      { manager: 'brew', name: 'node' },
      { manager: 'mise', name: 'node' },
    ],
  });
  expect(parsed.items).toHaveLength(2);
});

test('a mise tool name keeps its letter case, so names differing only in case are two items', () => {
  const parsed = doc({
    items: [
      { manager: 'mise', name: 'github:Owner/Repo' },
      { manager: 'mise', name: 'github:owner/repo' },
    ],
  });
  expect(parsed.items.map((item) => item.name)).toEqual(['github:Owner/Repo', 'github:owner/repo']);
});

test.each([
  ['a core: prefix', { name: 'core:node' }, 'declare it without core:'],
  ['tool options in brackets', { name: 'cargo:ripgrep[features=pcre2]' }, 'tool options'],
  ['an empty name', { name: '' }, 'one line'],
  ['a name with a line break', { name: 'node\nx' }, 'one line'],
  ['a name with NUL', { name: 'node\0' }, 'one line'],
  ['an empty version', { name: 'node', version: '' }, 'one line'],
  ['a version with a line break', { name: 'node', version: '22\n' }, 'one line'],
  ['a version on an absence', { name: 'node', version: '22', state: 'absent' }, 'no version'],
  ['a kind', { name: 'node', options: { kind: 'formula' } }, ''],
])('a mise item with %s is a configuration error', (_name, fields, message) => {
  const result = packageDocument.safeParse({ items: [{ manager: 'mise', ...fields }] });
  expect(result.success).toBe(false);
  expect(JSON.stringify(result.error?.issues)).toContain(message);
});

test('a duplicate mise declaration in one scope is refused', () => {
  expect(
    packageDocument.safeParse({
      items: [
        { manager: 'mise', name: 'node' },
        { manager: 'mise', name: 'node', version: '22' },
      ],
    }).success,
  ).toBe(false);
});

test('the mise setup step is replaceable as setup.mise under the step name packages.mise', () => {
  const parsed = doc({ setup: { mise: { check: 'mise-ok', apply: 'install-mise' } } });
  expect(parsed.setup?.mise).toMatchObject({
    name: 'packages.mise',
    check: 'mise-ok',
    apply: 'install-mise',
  });
  expect(composePackages([{ scope: 'base', value: parsed }], []).setup.mise?.name).toBe(
    'packages.mise',
  );
});
