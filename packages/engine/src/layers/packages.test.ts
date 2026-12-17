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

test('an apt item names a Debian binary package, with an architecture for a foreign one', () => {
  const parsed = doc({
    items: [
      { manager: 'apt', name: 'curl' },
      { manager: 'apt', name: 'libc6:i386', version: 'latest' },
      { manager: 'apt', name: 'g++', state: 'absent' },
      { manager: 'apt', name: 'libstdc++6:arm64' },
    ],
  });
  expect(parsed.items).toEqual([
    { manager: 'apt', name: 'curl', state: 'present' },
    { manager: 'apt', name: 'libc6:i386', state: 'present', version: 'latest' },
    { manager: 'apt', name: 'g++', state: 'absent' },
    { manager: 'apt', name: 'libstdc++6:arm64', state: 'present' },
  ]);
});

test('an apt package and a mise tool of the same name are different items, and apt names are case-exact', () => {
  expect(
    doc({
      items: [
        { manager: 'apt', name: 'ripgrep' },
        { manager: 'mise', name: 'ripgrep' },
      ],
    }).items,
  ).toHaveLength(2);
  expect(
    packageDocument.safeParse({
      items: [
        { manager: 'apt', name: 'curl' },
        { manager: 'apt', name: 'curl', version: 'latest' },
      ],
    }).success,
  ).toBe(false);
});

test.each([
  ['an upper-case name', { name: 'Curl' }, 'Debian package name'],
  ['a one-letter name', { name: 'c' }, 'Debian package name'],
  ['a leading dash', { name: '-curl' }, 'Debian package name'],
  ['a space', { name: 'curl wget' }, 'Debian package name'],
  ['a version in the name', { name: 'curl=8.0' }, 'Debian package name'],
  ['an empty architecture', { name: 'curl:' }, 'Debian package name'],
  ['two architectures', { name: 'libc6:i386:amd64' }, 'Debian package name'],
  ['the any architecture', { name: 'python3:any' }, 'a bare name'],
  ['the native architecture alias', { name: 'curl:native' }, 'a bare name'],
  ['the all architecture', { name: 'adduser:all' }, 'a bare name'],
  ['a malformed range', { name: 'curl', version: '>=8 <' }, 'latest'],
  ['latest on an absence', { name: 'curl', version: 'latest', state: 'absent' }, 'latest'],
  ['a kind', { name: 'curl', options: { kind: 'formula' } }, ''],
])('an apt item with %s is a configuration error', (_name, fields, message) => {
  const result = packageDocument.safeParse({ items: [{ manager: 'apt', ...fields }] });
  expect(result.success).toBe(false);
  expect(JSON.stringify(result.error?.issues)).toContain(message);
});

test('apt.elevation defaults to sudo, and a narrower scope replaces it as inventory is', () => {
  expect(composePackages([{ scope: 'base', value: doc({}) }], []).aptElevation).toBe('sudo');
  const origins: Origin[] = [];
  const parts = [
    { scope: 'base', value: doc({ apt: { elevation: 'sudo' } }) },
    { scope: 'tag-ci', value: doc({ apt: { elevation: 'user' } }) },
  ];
  expect(composePackages(parts, origins).aptElevation).toBe('user');
  expect(origins).toContainEqual({ path: ['packages', 'apt', 'elevation'], scopes: ['tag-ci'] });
  expect(() =>
    composePackages(
      [...parts, { scope: 'tag-dev', value: doc({ apt: { elevation: 'sudo' } }) }],
      [],
    ),
  ).toThrow(/conflicting declarations/);
});

test.each([
  ['root', { elevation: 'root' }],
  ['an unknown key', { elevation: 'sudo', sources: [] }],
  ['an apt setup step', undefined],
])('apt settings with %s are a configuration error', (_name, apt) => {
  const value = apt === undefined ? { setup: { apt: brew } } : { apt };
  expect(packageDocument.safeParse(value).success).toBe(false);
});

test('a tool overrides the scoped release age and conflicting tag defaults need a narrower choice', () => {
  const items = [
    { manager: 'mise', name: 'node', version: '22', options: { minimumReleaseAge: '0s' } },
    { manager: 'mise', name: 'jq', version: '>=1.7 <2' },
    { manager: 'apt', name: 'curl', version: '1:8.14.1-2~deb13+1' },
    { manager: 'apt', name: 'other', version: '>=18 <19' },
    { manager: 'brew', name: 'python@3.13', version: 'latest' },
  ];
  const age = (scope: string, minimumReleaseAge: string) => ({
    scope,
    value: doc({ mise: { minimumReleaseAge } }),
  });
  const choices = [
    { scope: 'base', value: doc({ items }) },
    age('tag-dev', '7d'),
    age('tag-ci', '1d'),
  ];
  expect(() => composePackages(choices, [])).toThrow(/conflicting declarations/);
  const origins: Origin[] = [];
  const result = composePackages([...choices, age('host-node-a', '2d')], origins);
  expect(result.items).toMatchObject([
    items[0],
    { ...items[1], options: { minimumReleaseAge: '2d' } },
    ...items.slice(2),
  ]);
  expect(origins).toContainEqual({
    path: ['packages', 'mise', 'minimumReleaseAge'],
    scopes: ['host-node-a'],
  });
});

test.each([
  { manager: 'brew', version: '>=1 <2' },
  { manager: 'mise', version: '>=1 <' },
  { manager: 'mise', version: '22 || 23' },
  { manager: 'apt', version: '1.*' },
  { manager: 'apt', version: '1.2-' },
  { manager: 'apt', version: '<19 || >=20' },
  { manager: 'mise', options: { minimumReleaseAge: '-1d' } },
  { manager: 'mise', options: { minimumReleaseAge: 1 } },
])('invalid package policy %j is refused', (fields) => {
  expect(packageDocument.safeParse({ items: [{ name: 'tool', ...fields }] }).success).toBe(false);
});

test('only a present range or latest may opt in, and a narrower declaration replaces permission', () => {
  const base = { name: 'node', manager: 'mise', autoUpdate: true };
  for (const item of [
    base,
    { ...base, state: 'absent' },
    { ...base, version: '22.4.1' },
    { ...base, version: '=22.4.1' },
    { ...base, version: 'lts' },
    { ...base, manager: 'apt', version: '18' },
    { ...base, manager: 'brew' },
    { ...base, version: '22', autoUpdate: 'true' },
  ]) {
    expect(packageDocument.safeParse({ items: [item] }).success).toBe(false);
  }
  const items = [
    { ...base, version: '22' },
    { ...base, manager: 'brew', version: 'latest' },
    { ...base, manager: 'apt', version: '>=18 <19' },
  ];
  const composed = composePackages(
    [
      { scope: 'base', value: doc({ items }) },
      {
        scope: 'host-node-a',
        value: doc({ items: [{ manager: 'brew', name: 'node', version: 'latest' }] }),
      },
    ],
    [],
  );
  expect(composed.items).toMatchObject([items[0], { manager: 'brew' }, items[2]]);
  expect(composed.items[1]).not.toHaveProperty('autoUpdate');
});

test.each(['mise', 'apt'])(
  '%s accepts inclusive bounds but never delegates an equality term',
  (manager) => {
    const parse = (version: string, autoUpdate = true) =>
      packageDocument.safeParse({ items: [{ manager, name: 'example', version, autoUpdate }] })
        .success;
    expect(parse('>=18 <=18.9')).toBe(true);
    expect(parse('=18.1')).toBe(false);
    expect(parse('>=18 =18.1 <19')).toBe(false);
    expect(parse('>=18 =18.1 <19', false)).toBe(true);
  },
);

test('network marks control attendance independently of package name and manager setup', () => {
  const item = { manager: 'apt', name: 'example-vpn', version: 'latest', autoUpdate: true };
  expect(packageDocument.safeParse({ items: [item] }).success).toBe(true);
  const bad = packageDocument.safeParse({ items: [{ ...item, changesNetwork: true }] });
  expect(bad.error?.issues[0]?.message).toContain('attended apply');
  const setup = doc({ setup: { mise: { changesNetwork: true, check: 'false', apply: 'true' } } });
  expect(setup.setup?.mise?.changesNetwork).toBe(true);
});

test.each([
  { manager: 'apt', name: 'wireguard-tools:amd64' },
  { manager: 'apt', name: 'nftables' },
  { manager: 'brew', name: 'Homebrew/core/openvpn' },
  { manager: 'brew', name: 'homebrew/cask/little-snitch', options: { kind: 'cask' } },
])('automatic upgrades cannot bypass the network check for $name', (entry) => {
  const item = { ...entry, changesNetwork: false, autoUpdate: true, version: 'latest' };
  expect(() => packageDocument.parse({ items: [item] })).toThrow(/attended apply/u);
});

test.each([
  { manager: 'apt', name: 'openvpn-doc' },
  { manager: 'brew', name: 'example/tools/openvpn' },
  { manager: 'mise', name: 'tailscale' },
])('only selected manager-specific names require network checks for $name', (entry) => {
  const item = { ...entry, autoUpdate: true, version: 'latest' };
  expect(packageDocument.parse({ items: [item] }).items[0]?.autoUpdate).toBe(true);
});
