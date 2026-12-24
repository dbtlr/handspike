import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { builtInFormulas } from '@handspike/engine/formulas/index.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { expect, test } from 'vite-plus/test';

import { hub } from '../application.js';
import { at, nodeReporter, writeCheckout } from '../apply/fixture.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';

const debian = (name: string, more = '') => `name: ${name}\nos: debian\n${more}`;
const mac = (name: string, more = '') => `name: ${name}\nos: darwin\n${more}`;

// Every path in `folder`, in one order.
const filesOf = (folder: string) =>
  readdirSync(folder, { recursive: true })
    .map(String)
    .toSorted((a, b) => a.localeCompare(b));

const check = async (files: Record<string, string>) => {
  const fleet = writeCheckout(files);
  // A database it would open or make has nowhere to be.
  const database = join(makeScratchDirectory('hub-fleet-check'), 'none', 'hub.db');
  const before = filesOf(fleet);
  const mock = mockProcess({
    argv: ['fleet', 'check', '--fleet', fleet],
    env: { HANDSPIKE_HUB_DATABASE: database },
  });
  const code = await hub.run({ process: mock });
  expect(existsSync(join(database, '..'))).toBe(false);
  expect(filesOf(fleet)).toEqual(before);
  return { code, fleet, result: JSON.parse(mock.stdout.text), text: mock.stderr.text };
};

const procedureFolder = {
  'fleet/hosts/node-a.yaml': debian('node-a', 'tags: [server]\n'),
  'fleet/hosts/node-b.yaml': debian('node-b', 'tags: [server]\n'),
};

test('fleet check names the refused file of every Node in one run', async () => {
  const { code, result, text } = await check({
    'fleet/hosts/node-a.yaml': debian('node-a'),
    'fleet/hosts/node-b.yaml': debian('node-b'),
    'fleet/hosts/node-c.yaml': debian('node-c'),
    'layers/host-node-a/files.yaml': '"/etc/tool": {mode: "0600"}\n',
    'layers/host-node-b/keys.yaml': 'theme: 1\n',
  });
  expect(code).toBe(65);
  expect(result.nodes).toEqual(['node-a', 'node-b', 'node-c']);
  expect(result.refusals).toMatchObject([
    { file: 'layers/host-node-a/files.yaml', nodes: ['node-a'], procedures: [] },
    { file: 'layers/host-node-b/keys.yaml', nodes: ['node-b'], procedures: [] },
  ]);
  expect(text).toContain('layers/host-node-a/files.yaml');
  expect(text).toContain('layers/host-node-b/keys.yaml');
});

test('fleet check passes a folder the Hub accepts, and says what it cannot see', async () => {
  const { code, result, text } = await check({
    'fleet/hosts/node-a.yaml': debian('node-a'),
    'layers/base/files/.toolrc': 'color = auto\n',
  });
  expect(code).toBe(0);
  expect(result).toMatchObject({ nodes: ['node-a'], procedures: [], refusals: [], warnings: [] });
  expect(result.notChecked.join('\n')).toMatch(/installed packages.*facts.*sudo.*files/su);
  expect(text).toContain(result.notChecked[0]);
});

test('fleet check names every Node file it cannot read, and still checks the other Nodes', async () => {
  const { code, result } = await check({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: plan9\n',
    'fleet/hosts/node-b.yaml': 'name: other\nos: debian\n',
    'fleet/hosts/node-c.yaml': debian('node-c'),
    // It selects a Node whose file is refused, so whether the stage selects one is unknown.
    'fleet/procedures/update.yaml':
      "stages: [{name: first, on: {node: node-a}, steps: [{name: go, apply: 'true'}]}]\n",
    'layers/host-node-c/jobs.yaml': 'Report: {}\n',
  });
  expect(code).toBe(65);
  expect(result.nodes).toEqual(['node-a', 'node-b', 'node-c']);
  expect(result.refusals.map(({ file }: { file: string }) => file)).toEqual([
    'fleet/hosts/node-a.yaml',
    'fleet/hosts/node-b.yaml',
    'layers/host-node-c/jobs.yaml',
  ]);
});

test('fleet check gives a problem several Nodes share once, with those Nodes', async () => {
  const { result, text } = await check({
    'fleet/hosts/node-a.yaml': debian('node-a'),
    'fleet/hosts/node-b.yaml': debian('node-b'),
    'layers/base/scripts.yaml': 'setup: {check: "true"}\n',
  });
  expect(result.refusals).toMatchObject([{ nodes: ['node-a', 'node-b'] }]);
  expect(text.match(/state present requires apply/gu)).toHaveLength(1);
});

test('fleet check gives a procedure step that lacks a variable, and sudo checks over the limit, once for all their Nodes', async () => {
  const steps = Array.from(
    { length: 17 },
    (_, index) =>
      `s${index}: {check: 'true', apply: 'true', passwordlessSudo: [{command: /bin/x${index}, args: []}]}\n`,
  );
  const { result } = await check({
    ...procedureFolder,
    'fleet/procedures/up.yaml': `stages: [{name: first, on: {tag: server}, steps: [{name: go, apply: 'true', inputs: {PORT: '\${port}'}}]}]\n`,
    'layers/base/scripts.yaml': steps.join(''),
  });
  expect(result.refusals).toMatchObject([{ nodes: ['node-a', 'node-b'], procedures: ['up'] }]);
  expect(result.warnings).toMatchObject([{ nodes: ['node-a', 'node-b'] }]);
});

test('fleet check names the file of each scope whose step or key does not compose', async () => {
  const step = `tool: {check: 'true', apply: 'true', inputs: {V: '\${port}'}}\n`;
  const { result } = await check({
    'fleet/hosts/node-a.yaml': debian('node-a'),
    'fleet/hosts/node-b.yaml': debian('node-b'),
    'fleet/hosts/node-c.yaml': debian('node-c'),
    'fleet/hosts/node-d.yaml': debian('node-d'),
    'layers/host-node-a/scripts.yaml': step,
    'layers/host-node-b/scripts.yaml': step,
    'layers/host-node-c/scripts.yaml':
      "other: {check: 'true', apply: 'true', inputs: {V: {step: gone, output: V}}}\n",
    'layers/host-node-d/keys.yaml': 'theme: {path: ~/.tool.json, format: json, key: [theme]}\n',
  });
  expect(result.refusals).toMatchObject([
    { file: expect.stringContaining('layers/host-node-a/scripts.yaml'), nodes: ['node-a'] },
    { file: expect.stringContaining('layers/host-node-b/scripts.yaml'), nodes: ['node-b'] },
    { file: expect.stringContaining('layers/host-node-c/scripts.yaml'), nodes: ['node-c'] },
    { file: 'layers/host-node-d/keys.yaml', nodes: ['node-d'] },
  ]);
});

test('fleet check refuses what only planning refuses: a Homebrew package on a Debian Node', async () => {
  const { code, result } = await check({
    'fleet/hosts/node-a.yaml': debian('node-a'),
    'fleet/hosts/node-b.yaml': mac('node-b'),
    'fleet/hosts/node-c.yaml': debian('node-c'),
    'layers/base/packages.yaml': 'items: [{manager: brew, name: jq}]\n',
  });
  expect(code).toBe(65);
  expect(result.refusals).toEqual([
    {
      file: 'layers/base/packages.yaml',
      nodes: ['node-a', 'node-c'],
      problem: expect.stringContaining('brew:formula:jq'),
      procedures: [],
    },
  ]);
});

test('fleet check refuses a Node name no command can address', async () => {
  const name = 'a'.repeat(64);
  const { code, result } = await check({ [`fleet/hosts/${name}.yaml`]: debian(name) });
  expect(code).toBe(65);
  expect(result.refusals).toMatchObject([{ file: `fleet/hosts/${name}.yaml`, nodes: [name] }]);
});

test('fleet check names every procedure it refuses: its format, its Nodes, its variables and its size', async () => {
  const steps = Array.from({ length: 513 }, (_, index) => `{name: s${index}, apply: 'true'}`);
  const { code, result } = await check({
    ...procedureFolder,
    'fleet/procedures/format.yaml': 'stages: []\n',
    'fleet/procedures/large.yaml': `stages: [{name: all, on: {node: node-a}, steps: [${steps.join(', ')}]}]\n`,
    'fleet/procedures/nobody.yaml':
      "stages: [{name: first, on: {tag: client}, steps: [{name: go, apply: 'true'}]}]\n",
    'fleet/procedures/ok.yaml': `inputs: [version]\nstages: [{name: first, on: {tag: server}, steps: [{name: go, apply: 'true', inputs: {VERSION: '\${version}'}}]}]\n`,
    'fleet/procedures/variable.yaml': `stages: [{name: first, on: {tag: server}, steps: [{name: go, apply: 'true', inputs: {PORT: '\${port}'}}]}]\n`,
    'layers/host-node-a/variables.yaml': 'port: 8080\n',
  });
  expect(code).toBe(65);
  expect(result.procedures).toEqual(['format', 'large', 'nobody', 'ok', 'variable']);
  expect(result.refusals).toMatchObject([
    { file: 'fleet/procedures/format.yaml', nodes: [], procedures: ['format'] },
    {
      file: 'fleet/procedures/large.yaml',
      nodes: ['node-a'],
      problem: expect.stringContaining('at most 512'),
      procedures: ['large'],
    },
    {
      file: 'fleet/procedures/nobody.yaml',
      problem: expect.stringContaining('selects no Node'),
      procedures: ['nobody'],
    },
    {
      file: expect.stringContaining('fleet/procedures/variable.yaml'),
      nodes: ['node-b'],
      problem: expect.stringContaining('port'),
      procedures: ['variable'],
    },
  ]);
});

const rollout = {
  ...procedureFolder,
  'fleet/procedures/release.yaml':
    'stages: [{name: first, on: {tag: server}, rollout: [{file: ~/.toolrc}]}]\n',
};

test('fleet check refuses a rollout stage whose entry no Node declares', async () => {
  const { code, result } = await check(rollout);
  expect(code).toBe(65);
  expect(result.refusals).toMatchObject([
    { file: 'fleet/procedures/release.yaml', procedures: ['release'] },
  ]);
});

// The first stage lists `entry`, and the last one selects no Node.
const lists = (entry: string) =>
  `stages: [{name: first, on: {tag: server}, rollout: [{step: ${entry}}]}, {name: last, on: {tag: gone}, rollout: [{step: own}]}]\n`;

test('fleet check gives the first refused rollout of each procedure', async () => {
  const { result } = await check({
    ...procedureFolder,
    'fleet/procedures/one.yaml': lists('missing'),
    'fleet/procedures/three.yaml': lists('own'),
    'fleet/procedures/two.yaml': lists('absent'),
    'layers/base/scripts.yaml': "own: {check: 'true', apply: 'true'}\n",
  });
  expect(result.refusals).toMatchObject([
    { problem: expect.stringContaining('step missing'), procedures: ['one'] },
    { problem: expect.stringContaining('selects no Node'), procedures: ['three'] },
    { problem: expect.stringContaining('step absent'), procedures: ['two'] },
  ]);
});

test('fleet check says when it left the rollout stages unchecked for another refusal', async () => {
  const { result, text } = await check({
    ...rollout,
    'layers/host-node-b/keys.yaml': 'theme: 1\n',
  });
  expect(result.refusals).toMatchObject([{ file: 'layers/host-node-b/keys.yaml' }]);
  expect(result.notChecked[0]).toMatch(/rollout/u);
  expect(text).toContain(result.notChecked[0]);
});

test('fleet check refuses every procedure file with another ending, which would hold nothing', async () => {
  const { code, result } = await check({
    ...procedureFolder,
    'fleet/procedures/restore.yml': 'stages: []\n',
    'fleet/procedures/update.yml': 'stages: []\n',
    'layers/host-node-b/keys.yaml': 'theme: 1\n',
  });
  expect(code).toBe(65);
  expect(result.refusals.map(({ file }: { file: string }) => file)).toEqual([
    'layers/host-node-b/keys.yaml',
    'fleet/procedures/restore.yml',
    'fleet/procedures/update.yml',
  ]);
});

test('fleet check refuses the retired roles once, whatever the Nodes', async () => {
  const { code, result } = await check({
    ...procedureFolder,
    'layers/role-server/files/item': 'text\n',
  });
  expect(code).toBe(65);
  expect(result.refusals).toMatchObject([{ file: 'layers/role-server' }]);
});

test('fleet check warns of what the Hub accepts and no Node can get, and passes', async () => {
  const commands = Array.from(
    { length: 17 },
    (_, index) =>
      `s${index}: {check: 'true', apply: 'true', elevation: sudo, passwordlessSudo: [{command: /bin/x${index}, args: []}]}`,
  );
  const { code, result, text } = await check({
    'fleet/hosts/node-a.yaml': mac('node-a', 'checkInInterval: 1\n'),
    'layers/base/files/.large': 'x'.repeat(300_000),
    'layers/base/jobs.yaml':
      'report: {command: /bin/true, log: /var/log/report.log, schedule: {everyMinutes: 15}, account: worker}\n',
    'layers/base/packages.yaml': 'items: [{manager: apt, name: jq}]\n',
    'layers/base/scripts.yaml': `${commands.join('\n')}\n`,
  });
  expect(code).toBe(0);
  expect(result.refusals).toEqual([]);
  const problems = result.warnings.map(({ problem }: { problem: string }) => problem).join('\n');
  for (const each of [
    'checkInInterval to 1',
    '~/.large',
    'job report',
    'apt:jq',
    'sudo checks for the Node exceed',
  ]) {
    expect(problems).toContain(each);
    expect(text).toContain(each);
  }
  expect(result.warnings).toHaveLength(5);
});

test('fleet check does not warn of an apt package that a Mac is to lack, which it does', async () => {
  const { code, result } = await check({
    'fleet/hosts/node-a.yaml': mac('node-a'),
    'layers/base/packages.yaml': 'items: [{manager: apt, name: jq, state: absent}]\n',
  });
  expect(code).toBe(0);
  expect(result.warnings).toEqual([]);
});

test('fleet check warns of a first apply too large for one run', async () => {
  const { code, result } = await check({
    'fleet/hosts/node-a.yaml': debian('node-a'),
    'layers/base/scripts.yaml': Array.from(
      { length: 513 },
      (_, index) => `s${index}: {check: 'true', apply: 'true'}\n`,
    ).join(''),
  });
  expect(code).toBe(0);
  expect(result.warnings).toMatchObject([
    { nodes: ['node-a'], problem: expect.stringContaining('at most 512') },
  ]);
});

test('fleet check passes a folder that declares no Node, and says so', async () => {
  const { code, text } = await check({ 'fleet/hosts/README.md': 'None yet.\n' });
  expect(code).toBe(0);
  expect(text).toContain('declares no Node');
});

test('fleet check without --fleet fails naming the option', async () => {
  const mock = mockProcess({ argv: ['fleet', 'check'] });
  expect(await hub.run({ process: mock })).not.toBe(0);
  expect(mock.stderr.text).toContain('--fleet');
});

// Each folder is refused, or not, for what it declares alone, so a Node that has just paired gets the
// same answer from its plan.
test.each<[string, boolean, Record<string, string>]>([
  ['a file', true, { 'layers/base/files/.toolrc': 'a\n' }],
  [
    'a Homebrew package',
    false,
    { 'layers/base/packages.yaml': 'items: [{manager: brew, name: jq}]' },
  ],
  ['an apt package', true, { 'layers/base/packages.yaml': 'items: [{manager: apt, name: jq}]' }],
  ['a mise tool', true, { 'layers/base/packages.yaml': 'items: [{manager: mise, name: node}]' }],
  [
    'a template without its variable',
    false,
    {
      'layers/base/files.yaml': '"~/.toolrc": {template: true}',
      'layers/base/files/.toolrc': `port = \${port}\n`,
    },
  ],
  [
    'steps in a cycle',
    false,
    {
      'layers/base/scripts.yaml':
        "a: {check: 'true', apply: 'true', outputs: [X], inputs: {Y: {step: b, output: Y}}}\nb: {check: 'true', apply: 'true', outputs: [Y], inputs: {X: {step: a, output: X}}}\n",
    },
  ],
  [
    'an operation name past the limit of a run',
    false,
    {
      'layers/base/scripts.yaml': `? ${'n'.repeat(1100)}\n: {check: 'true', apply: 'true'}\n`,
    },
  ],
  [
    'a value the digest of a plan cannot carry',
    false,
    {
      'layers/base/keys.yaml':
        'offset: {path: ~/.tool.json, format: json, key: [offset], hold: enforce, value: -0}\n',
    },
  ],
  ['a procedure that does not read', false, { 'fleet/procedures/update.yaml': 'stages: []' }],
  [
    'a rollout entry nothing declares',
    false,
    {
      'fleet/procedures/update.yaml':
        'stages: [{name: first, on: {node: node-a}, rollout: [{step: gone}]}]',
    },
  ],
])('fleet check and node plan agree on %s', async (_, accepted, files) => {
  const { code, fleet } = await check({ 'fleet/hosts/node-a.yaml': debian('node-a'), ...files });
  expect(code).toBe(accepted ? 0 : 65);
  const database = join(makeScratchDirectory('hub-fleet-check-plan'), 'hub.db');
  const opened = openDatabase(database);
  const node = nodeIdentitySchema.parse('node-a');
  pairForTest(opened, node, at(0));
  const formulas = [...builtInFormulas.values()].map(({ name, version }) => ({ name, version }));
  nodeReporter(opened, node).report({ formulas });
  opened.close();
  const argv = ['node', 'plan', 'node-a', '--fleet', fleet, '--database', database];
  expect((await hub.run({ process: mockProcess({ argv }) })) === 0).toBe(accepted);
});
