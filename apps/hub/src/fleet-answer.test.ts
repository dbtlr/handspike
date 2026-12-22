import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { maxCaptureScopeFiles } from '@handspike/api/report.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { fleetAnswerSource, nodeFleetAnswer } from './fleet-answer.js';
import type { NodeFleetAnswer } from './fleet-answer.js';

// A Fleet configuration checkout holding `files`, each path relative to its root.
function checkout(files: Record<string, string>): string {
  const dir = makeScratchDirectory('hub-fleet-answer');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

const nodeA = { 'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n' };

// Node A's file, setting `checkInInterval` to `value` as YAML writes it.
const nodeAWithInterval = (value: string) => ({
  'fleet/hosts/node-a.yaml': `name: node-a\nos: debian\ncheckInInterval:${value === '' ? '' : ` ${value}`}\n`,
});

// Every Node reports its package managers by default: Homebrew on macOS, and mise anywhere.
const defaultPackages = { inventory: true, items: [] };
const defaultScope = { files: [], packages: defaultPackages, workspaceRoot: '~/workspaces' };

test('names the files the layers own, in one fixed order, with the fixed workspace root older Agents require', async () => {
  const dir = checkout({
    ...nodeA,
    'layers/base/files/.gitconfig': '[user]\n',
    'layers/base/files/.zshrc': 'export A=1\n',
    'layers/host-node-a/files/.config/tmux/tmux.conf': 'set -g mouse on\n',
  });
  expect((await nodeFleetAnswer('node-a', dir)).captureScope).toEqual({
    files: ['~/.config/tmux/tmux.conf', '~/.gitconfig', '~/.zshrc'],
    packages: defaultPackages,
    workspaceRoot: '~/workspaces',
  });
});

test('a configuration that still declares a workspace root has neither, and the reason says to remove it', async () => {
  const answer = await nodeFleetAnswer(
    'node-a',
    checkout({ ...nodeAWithInterval('600'), 'layers/base/workspaces.yaml': 'root: ~/work\n' }),
  );
  expect(answer).not.toHaveProperty('captureScope');
  expect(answer).not.toHaveProperty('checkInInterval');
  expect(answer.reasons.configuration).toContain('layers/base/workspaces.yaml');
  expect(answer.reasons.configuration).toContain('remove it');
});

test('a configuration that declares no files names no files', async () => {
  expect(await nodeFleetAnswer('node-a', checkout(nodeA))).toEqual({
    captureScope: defaultScope,
    checkInInterval: null,
    reasons: {},
  });
});

test.each([
  ['the shortest', '10', 10],
  ['a whole number', '600', 600],
  ['the longest', '86400', 86_400],
])('a file that sets %s interval within the bounds names it', async (_label, value, seconds) => {
  expect(await nodeFleetAnswer('node-a', checkout(nodeAWithInterval(value)))).toEqual({
    captureScope: defaultScope,
    checkInInterval: seconds,
    reasons: {},
  });
});

test('a file that sets the interval empty names that it sets none', async () => {
  expect(await nodeFleetAnswer('node-a', checkout(nodeAWithInterval('')))).toEqual({
    captureScope: defaultScope,
    checkInInterval: null,
    reasons: {},
  });
});

test.each([
  ['below the bounds', '9', '9'],
  ['above the bounds', '86401', '86401'],
  ['not whole', '60.5', '60.5'],
  ['negative', '-30', '-30'],
  // YAML reads these as numbers that are not finite.
  ['infinite', '.inf', 'Infinity'],
  ['past the largest number', '1e400', 'Infinity'],
  ['not a number', '.nan', 'NaN'],
])(
  'a file that sets an interval %s names none, with the reason, and still names the scope',
  async (_label, value, shown) => {
    const answer = await nodeFleetAnswer('node-a', checkout(nodeAWithInterval(value)));
    expect(answer.captureScope).toEqual(defaultScope);
    expect(answer).not.toHaveProperty('checkInInterval');
    expect(answer.reasons.checkInInterval).toContain(shown);
    expect(answer.reasons.configuration).toBeUndefined();
  },
);

test('a file that sets an interval that is not a number is a configuration the Hub cannot read', async () => {
  const answer = await nodeFleetAnswer('node-a', checkout(nodeAWithInterval('soon')));
  expect(answer).toEqual({ reasons: { configuration: expect.stringContaining('node-a') } });
});

test('a Node the checkout does not declare has neither, and the reason names it', async () => {
  const answer = await nodeFleetAnswer('node-b', checkout(nodeAWithInterval('600')));
  expect(answer).not.toHaveProperty('captureScope');
  expect(answer).not.toHaveProperty('checkInInterval');
  expect(answer.reasons.configuration).toContain('node-b');
});

test('a configuration that does not read has neither, and the reason names the file', async () => {
  const answer = await nodeFleetAnswer(
    'node-a',
    checkout({ ...nodeAWithInterval('600'), 'layers/base/files/.x.json.yaml': 'a: [unclosed\n' }),
  );
  expect(answer).not.toHaveProperty('captureScope');
  expect(answer).not.toHaveProperty('checkInInterval');
  expect(answer.reasons.configuration).toContain('.x.json.yaml');
});

test('a folder with no fleet at all has neither and does not throw', async () => {
  const answer = await nodeFleetAnswer('node-a', checkout({}));
  expect(answer).toEqual({ reasons: { configuration: expect.any(String) } });
});

test('a scope past the bounds of an answer is none, with its reason, and the interval is still named', async () => {
  const many: Record<string, string> = {};
  for (let n = 0; n <= maxCaptureScopeFiles; n += 1) {
    many[`layers/base/files/f${n}`] = 'x';
  }
  const answer = await nodeFleetAnswer(
    'node-a',
    checkout({ ...nodeAWithInterval('600'), ...many }),
  );
  expect(answer).not.toHaveProperty('captureScope');
  expect(answer.reasons.captureScope).toContain('bounds');
  expect(answer.checkInInterval).toBe(600);
  // It writes more files than a scope may hold, which outlasts the default limit on a busy machine.
}, 30_000);

test('the source says why a Node has no scope once for each reason, and not again while it holds', async () => {
  const dir = checkout(nodeA);
  const warnings: string[] = [];
  const source = fleetAnswerSource({ checkout: dir, warn: (message) => warnings.push(message) });
  const missing = nodeIdentitySchema.parse('node-b');
  expect(await source(missing)).toEqual({});
  expect(await source(missing)).toEqual({});
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain('node-b');
  // Another Node has its own reason, and one that has a scope says nothing.
  expect(await source(nodeIdentitySchema.parse('node-c'))).toEqual({});
  expect(warnings).toHaveLength(2);
  expect(await source(nodeIdentitySchema.parse('node-a'))).toEqual({
    captureScope: defaultScope,
    checkInInterval: null,
  });
  expect(warnings).toHaveLength(2);
  // A Node that loses its scope is said again, and then not again while the reason holds.
  mkdirSync(join(dir, 'layers/base/files'), { recursive: true });
  writeFileSync(join(dir, 'layers/base/files/.x.json.yaml'), 'a: [unclosed\n');
  expect(await source(nodeIdentitySchema.parse('node-a'))).toEqual({});
  expect(await source(nodeIdentitySchema.parse('node-a'))).toEqual({});
  expect(warnings).toHaveLength(3);
});

test('the source warns once of an interval out of bounds, names the scope, and warns afresh when it returns', async () => {
  const dir = checkout(nodeAWithInterval('5'));
  const warnings: string[] = [];
  const source = fleetAnswerSource({ checkout: dir, warn: (message) => warnings.push(message) });
  const nodeId = nodeIdentitySchema.parse('node-a');
  expect(await source(nodeId)).toEqual({ captureScope: defaultScope });
  expect(await source(nodeId)).toEqual({ captureScope: defaultScope });
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain('check-in interval');
  expect(warnings[0]).toContain('node-a');
  expect(warnings[0]).not.toContain('capture scope');
  writeFileSync(
    join(dir, 'fleet/hosts/node-a.yaml'),
    'name: node-a\nos: debian\ncheckInInterval: 60\n',
  );
  expect(await source(nodeId)).toEqual({ captureScope: defaultScope, checkInInterval: 60 });
  writeFileSync(
    join(dir, 'fleet/hosts/node-a.yaml'),
    'name: node-a\nos: debian\ncheckInInterval: 5\n',
  );
  expect(await source(nodeId)).toEqual({ captureScope: defaultScope });
  expect(warnings).toHaveLength(2);
});

test('a lookup that does not settle within the bound gives neither, says why once, and the next one is asked afresh', async () => {
  const warnings: string[] = [];
  let asked = 0;
  const source = fleetAnswerSource({
    boundMs: 20,
    checkout: '/unused',
    lookup: async () => {
      asked += 1;
      return Promise.withResolvers<never>().promise;
    },
    warn: (message) => warnings.push(message),
  });
  const nodeId = nodeIdentitySchema.parse('node-a');
  expect(await source(nodeId)).toEqual({});
  expect(await source(nodeId)).toEqual({});
  expect(asked).toBe(2);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain('node-a');
  expect(warnings[0]).toContain('20 ms');
});

test('a Node warned once and then given a scope is warned afresh when the same reason returns', async () => {
  const warnings: string[] = [];
  const answers: NodeFleetAnswer[] = [
    { reasons: { configuration: 'broken' } },
    { captureScope: { files: [], workspaceRoot: '~/w' }, checkInInterval: null, reasons: {} },
    { reasons: { configuration: 'broken' } },
  ];
  const source = fleetAnswerSource({
    checkout: '/unused',
    lookup: async () => answers.shift() ?? { reasons: { configuration: 'broken' } },
    warn: (message) => warnings.push(message),
  });
  const nodeId = nodeIdentitySchema.parse('node-a');
  await source(nodeId);
  await source(nodeId);
  await source(nodeId);
  expect(warnings).toHaveLength(2);
});

test('the capture scope names the checks selected by effective scripts once in stable order', async () => {
  const dir = checkout({
    ...nodeA,
    'layers/base/scripts.yaml': `
setup:
  needsFacts: [homebrew]
  check: "true"
  apply: "true"
other:
  needsFacts: [git, 'program:clang++']
  check: "true"
  apply: "true"
`,
    'layers/host-node-a/scripts.yaml': `
setup:
  needsFacts: ['writable:~/Build Tools', git]
  check: "true"
  apply: "true"
`,
  });
  expect((await nodeFleetAnswer('node-a', dir)).captureScope).toEqual({
    ...defaultScope,
    needsFacts: ['git', 'program:clang++', 'writable:~/Build Tools'],
  });
});

test.each([
  ['count', 65, 1],
  ['bytes', 10, 840],
] as const)(
  'exceeding the combined check %s limit preserves file and key capture and warns once',
  async (_kind, count, length) => {
    const step = (prefix: string) => ({
      apply: 'true',
      check: 'true',
      needsFacts: Array.from(
        { length: count },
        (_, i) => `writable:/${prefix}${i}/${'a'.repeat(length)}`,
      ),
    });
    const dir = checkout({
      ...nodeA,
      'layers/base/files/.extra': 'content',
      'layers/base/keys.yaml':
        'theme: {path: ~/.prefs.json, format: json, key: [theme], hold: enforce, value: dark}',
      'layers/base/scripts.yaml': JSON.stringify({ first: step('a'), second: step('b') }),
    });
    const warnings: string[] = [];
    const answer = fleetAnswerSource({ checkout: dir, warn: (message) => warnings.push(message) });
    const node = nodeIdentitySchema.parse('node-a');
    const scope = (await answer(node)).captureScope;
    expect(scope).toMatchObject({ files: ['~/.extra'], keys: [{ path: '~/.prefs.json' }] });
    expect(scope).not.toHaveProperty('needsFacts');
    expect((await answer(node)).captureScope).toEqual(scope);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('inventory checks');
  },
);

test('a Mac captures Homebrew before any declaration and receives package selection without installer code', async () => {
  const host = { 'fleet/hosts/node-a.yaml': 'name: node-a\nos: darwin\n' };
  const initial = await nodeFleetAnswer('node-a', checkout(host));
  expect(initial.captureScope?.packages).toEqual({ inventory: true, items: [] });
  const scoped = await nodeFleetAnswer(
    'node-a',
    checkout({
      ...host,
      'layers/base/packages.yaml':
        'inventory: false\nitems: [{manager: brew, name: editor, options: {kind: cask, greedy: true}}]',
    }),
  );
  expect(scoped.captureScope?.packages).toEqual({
    inventory: false,
    items: [{ greedy: true, kind: 'cask', manager: 'brew', name: 'editor', state: 'present' }],
  });
});

test('only selected, distinct sudo checks reach the paired Agent with no script bodies', async () => {
  const calls = [
    { args: ['one word'], command: '/usr/bin/example' },
    { args: ['one', 'word'], command: '/usr/bin/example' },
  ];
  const step = (passwordlessSudo: typeof calls) => ({
    apply: 'private',
    check: 'exit 1',
    passwordlessSudo,
  });
  const dir = checkout({
    ...nodeA,
    'layers/base/scripts.yaml': JSON.stringify({
      replaced: step([{ args: [], command: '/other' }]),
      second: step(calls),
    }),
    'layers/host-node-a/scripts.yaml': JSON.stringify({ replaced: step(calls.slice(0, 1)) }),
  });
  expect((await nodeFleetAnswer('node-a', dir)).captureScope).toEqual({
    ...defaultScope,
    passwordlessSudo: calls,
  });
});

test.each([
  ['a root step', { 'scripts.yaml': "a: {elevation: root, check: 'true', apply: 'true'}" }, true],
  [
    'an absent sudo step',
    { 'scripts.yaml': "a: {state: absent, elevation: sudo, check: 'true', down: 'true'}" },
    true,
  ],
  ['an ordinary step', { 'scripts.yaml': "a: {check: 'true', apply: 'true'}" }, false],
  ['an apt item', { 'packages.yaml': 'items: [{manager: apt, name: jq}]' }, true],
  [
    'an apt item on a Node whose rules cover apt-get',
    { 'packages.yaml': 'items: [{manager: apt, name: jq}]\napt: {elevation: user}' },
    false,
  ],
  ['a mise tool', { 'packages.yaml': 'items: [{manager: mise, name: node}]' }, false],
  [
    'a system schedule',
    {
      'jobs.yaml':
        "sync: {command: /bin/sync, log: /tmp/sync.log, availability: unattended, schedule: {at: ['02:00']}}",
    },
    true,
  ],
  [
    'a session schedule',
    { 'jobs.yaml': "sync: {command: /bin/sync, log: /tmp/sync.log, schedule: {at: ['02:00']}}" },
    false,
  ],
])(
  'the Agent is asked for full passwordless sudo only for root work: %s',
  async (_n, base, asks) => {
    const dir = checkout({
      ...nodeA,
      ...Object.fromEntries(
        Object.entries(base).map(([name, text]) => [`layers/base/${name}`, text]),
      ),
    });
    const answer = await nodeFleetAnswer('node-a', dir);
    expect(answer.reasons).toEqual({});
    expect(answer.captureScope?.fullPasswordlessSudo).toBe(asks ? true : undefined);
  },
);

test('the Agent is also asked while a Node has root work its configuration does not declare', async () => {
  let open = true;
  const source = fleetAnswerSource({
    checkout: checkout(nodeA),
    hasOpenRootWork: () => open,
    warn: () => {},
  });
  const nodeId = nodeIdentitySchema.parse('node-a');
  expect((await source(nodeId)).captureScope).toEqual({
    ...defaultScope,
    fullPasswordlessSudo: true,
  });
  open = false;
  expect((await source(nodeId)).captureScope).toEqual(defaultScope);
});

test('excess sudo checks leave the rest of the capture scope intact', async () => {
  const count = 9;
  const step = (start: number) => ({
    apply: 'private',
    check: 'exit 1',
    needsFacts: ['git'],
    passwordlessSudo: Array.from({ length: count }, (_, i) => ({
      args: [String(start + i)],
      command: '/example',
    })),
  });
  const answer = await nodeFleetAnswer(
    'node-a',
    checkout({
      ...nodeA,
      'layers/base/scripts.yaml': JSON.stringify({ first: step(0), second: step(count) }),
    }),
  );
  expect(answer.captureScope).toEqual({ ...defaultScope, needsFacts: ['git'] });
  expect(answer.reasons.passwordlessSudo).toBeDefined();
});

const procedure = (steps: string, on = '{node: node-a}') =>
  `stages: [{name: only, on: ${on}, steps: [${steps}]}]`;
const listed = (name: string, count = 1) =>
  `{name: ${name}, elevation: sudo, apply: x, passwordlessSudo: [${Array.from({ length: count }, (_, index) => `{command: /bin/${name}, args: ["${String(index)}"]}`).join(', ')}]}`;

const scopeFor = async (text: string) =>
  (await nodeFleetAnswer('node-a', checkout({ ...nodeA, 'fleet/procedures/update.yaml': text })))
    .captureScope;

test('a Node a procedure selects is asked for its sudo rules, though its own configuration needs none', async () => {
  expect(await scopeFor(procedure('{name: go, apply: x}'))).toEqual(defaultScope);
  expect(await scopeFor(procedure('{name: go, elevation: root, apply: x}'))).toEqual({
    ...defaultScope,
    fullPasswordlessSudo: true,
  });
  expect(await scopeFor(procedure(listed('tool')))).toMatchObject({
    fullPasswordlessSudo: true,
    passwordlessSudo: [{ args: ['0'], command: '/bin/tool' }],
  });
  expect(
    await scopeFor(procedure('{name: go, elevation: root, apply: x}', '{tag: other}')),
  ).toEqual(defaultScope);
});

test('a procedure that does not read leaves the Node’s own capture scope as it is', async () => {
  const dir = checkout({ ...nodeA, 'fleet/procedures/update.yaml': 'stages: 1\n' });
  expect(await nodeFleetAnswer('node-a', dir)).toEqual({
    captureScope: defaultScope,
    checkInInterval: null,
    reasons: {},
  });
});

test('procedures that would pass the limit of sudo checks withdraw only their own', async () => {
  const dir = checkout({
    ...nodeA,
    'fleet/procedures/update.yaml': procedure(listed('tool', 16)),
    'layers/base/scripts.yaml':
      'own: {check: x, apply: y, passwordlessSudo: [{command: /bin/own, args: []}]}\n',
  });
  const { captureScope, reasons } = await nodeFleetAnswer('node-a', dir);
  expect(captureScope?.passwordlessSudo).toEqual([{ args: [], command: '/bin/own' }]);
  expect(captureScope?.fullPasswordlessSudo).toBe(true);
  expect(reasons.passwordlessSudo).toBeUndefined();
  expect(reasons.procedureSudo).toContain('16');
});
