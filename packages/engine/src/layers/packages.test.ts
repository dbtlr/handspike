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
