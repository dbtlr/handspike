import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describePlan } from '@handspike/api/describe.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { sha256 } from '@handspike/engine/capture/files.js';
import { stableJson } from '@handspike/engine/settings/values.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { test, expect, onTestFinished } from 'vite-plus/test';

import { nodeCredentials } from '../database/credentials.js';
import { inventoryRecorder } from '../database/inventory.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { at, writeCheckout, nodeReporter } from './fixture.js';
import { planNode, planView } from './plan.js';

const hello = { greedy: false, kind: 'formula', manager: 'brew', name: 'hello', state: 'present' };
const reading = {
  checks: [],
  installed: true,
  markers: [],
  otherOwner: true,
  rows: [],
  selection: sha256(stableJson({ inventory: true, items: [hello] })),
  writable: true,
};
const formulas = [
  { name: 'packages.item', version: 1 },
  { name: 'scripts.step', version: 1 },
  { name: 'files.link', version: 1 },
];

function mac() {
  const node = nodeIdentitySchema.parse('node-a');
  const database = openDatabase(join(makeScratchDirectory('packages-'), 'hub.db'));
  onTestFinished(() => database.close());
  const credentials = nodeCredentials(database);
  pairForTest(database, node, at(0));
  const agent = credentials.pairingHashes(node)!.agentCredentialSha256;
  const reporter = nodeReporter(database, node);
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: darwin\n',
    'layers/base/packages.yaml': 'items: [{manager: brew, name: hello}]',
  });
  const publish = inventoryRecorder(database, () => at(4));
  let sequence = 0;
  function inspect(brew: 'yes' | 'no', tools: 'yes' | 'no' = 'yes') {
    publish(agent, {
      inventory: {
        account: 'user',
        architecture: 'arm64',
        collectedAt: at(1),
        cores: 2,
        cpu: 'arm64',
        disks: [],
        facts: {
          git: { status: tools },
          homebrew: { status: brew },
          'xcode-tools': { status: tools },
        },
        groups: [],
        issues: [],
        locations: [],
        memoryBytes: 2048,
        platform: 'Darwin',
        release: '15',
        software: [],
      },
      sequence: ++sequence,
    });
  }
  const plan = async (sudo = false) => {
    const result = await planNode({ checkout, database, now: () => at(5) }, node, 'operator', sudo);
    if (result.kind !== 'planned') {
      throw new Error(JSON.stringify(result));
    }
    return result.plan;
  };
  return { checkout, inspect, plan, reporter };
}

test('a different owner warns, and only write access releases a package change even with sudo', async () => {
  const { inspect, plan, reporter, checkout } = mac();
  writeFileSync(join(checkout, 'layers/base/files.yaml'), '"~/link": {link: "~/target"}');
  inspect('yes');
  reporter.report({
    formulas,
    observed: {
      packages: {
        data: { ...reading, writable: false },
        provider: 'packages',
        status: 'captured',
        summary: '',
      },
    },
    platform: 'darwin',
  });
  const held = await plan(true);
  expect(held.run.map((r) => r.operation.id)).toEqual(['files.link:~/link']);
  expect(held.held.map((h) => h.id)).toContain('packages.item:brew:formula:hello');
  expect(describePlan(planView(held)).join('\n')).not.toContain('ownership, which is held');
  expect(describePlan(planView(held)).join('\n')).toContain(
    'grant write access or change ownership',
  );
  reporter.report({
    formulas,
    observed: {
      packages: { data: reading, provider: 'packages', status: 'captured', summary: '' },
    },
    platform: 'darwin',
  });
  const ready = await plan();
  expect(ready.run.map((r) => r.operation.id)).toContain('packages.item:brew:formula:hello');
  expect(ready.run.some((r) => r.needsSudo)).toBe(false);
  expect(describePlan(planView(ready)).join('\n')).toContain('another account');
});

test('fresh setup orders developer tools, Homebrew and packages and propagates the authorization hold', async () => {
  const { inspect, plan, reporter } = mac();
  reporter.report({
    formulas,
    observed: {
      packages: {
        data: { ...reading, installed: false, otherOwner: false, writable: false },
        provider: 'packages',
        status: 'captured',
        summary: '',
      },
    },
    platform: 'darwin',
  });
  expect((await plan(true)).run).toEqual([]);
  inspect('no', 'no');
  const ordinary = await plan();
  expect(ordinary.run).toEqual([]);
  expect(ordinary.held.map((h) => h.id)).toContain('packages.item:brew:formula:hello');
  const authorized = await plan(true);
  const ops = authorized.run.map((r) => r.operation);
  expect(ops.map((op) => op.id)).toEqual([
    'scripts.step:packages.xcode',
    'scripts.step:packages.homebrew',
    'packages.item:brew:formula:hello',
  ]);
  expect(ops[1]?.requires).toContain('scripts.step:packages.xcode');
  expect(ops[2]?.requires).toContain('scripts.step:packages.homebrew');
  inspect('no', 'yes');
  expect((await plan(true)).run.map((r) => r.operation.id)).toEqual([
    'scripts.step:packages.homebrew',
    'packages.item:brew:formula:hello',
  ]);
});

test('a changed selection waits, a failed listing refuses planning, and withdrawal only retires the check', async () => {
  const { inspect, plan, reporter, checkout } = mac();
  inspect('yes');
  const checks = [{ installedByHandspike: true, item: hello, versions: ['1'] }];
  const rows = [
    {
      declared: true,
      installedByHandspike: true,
      kind: 'formula',
      manager: 'brew',
      name: 'hello',
      outdated: true,
      reason: 'direct',
      versions: ['1'],
    },
  ];
  reporter.report({
    formulas,
    observed: {
      packages: {
        data: { ...reading, checks, rows },
        provider: 'packages',
        status: 'captured',
        summary: '',
      },
    },
    platform: 'darwin',
  });
  expect((await plan()).run).toEqual([]);
  const path = join(checkout, 'layers/base/packages.yaml');
  writeFileSync(path, 'items: [{manager: brew, name: hello, version: latest}]');
  expect((await plan()).held).toHaveLength(1);
  reporter.report({
    formulas,
    observed: { packages: { provider: 'packages', status: 'failed', summary: 'listing failed' } },
    platform: 'darwin',
  });
  await expect(plan()).rejects.toThrow('capture-failed');
  reporter.report({
    formulas,
    observed: {
      packages: {
        data: {
          ...reading,
          checks,
          rows,
          selection: sha256(
            stableJson({ inventory: true, items: [{ ...hello, version: 'latest' }] }),
          ),
        },
        provider: 'packages',
        status: 'captured',
        summary: '',
      },
    },
    platform: 'darwin',
  });
  expect((await plan()).run[0]?.operation.inputs).toMatchObject({ version: 'latest' });
  writeFileSync(path, 'items: []');
  expect((await plan()).run.map((r) => r.operation.inputs)).toEqual([
    { item: hello, retire: true },
  ]);
});

test('withdrawing the last declaration also retires an unchecked marker without needing Homebrew', async () => {
  const { checkout, plan, reporter } = mac();
  writeFileSync(join(checkout, 'layers/base/packages.yaml'), 'items: []');
  reporter.report({
    formulas,
    observed: {
      packages: {
        data: { ...reading, markers: ['packages.item:brew:formula:hello'] },
        provider: 'packages',
        status: 'captured',
        summary: '',
      },
    },
    platform: 'darwin',
  });
  const result = await plan();
  expect(result.run.map((r) => r.operation.id)).toEqual(['packages.item:brew:formula:hello']);
  expect(result.run[0]?.operation.inputs).toMatchObject({ retire: true });
});

test('a tap prerequisite follows the same native identity as a qualified formula', async () => {
  const { checkout, reporter, inspect, plan } = mac();
  inspect('yes');
  writeFileSync(
    join(checkout, 'layers/base/packages.yaml'),
    'items: [{manager: brew, name: example/tools/hello}, {manager: brew, name: example/homebrew-tools, options: {kind: tap}}]',
  );
  const items = [
    { ...hello, name: 'example/tools/hello' },
    { ...hello, kind: 'tap', name: 'example/homebrew-tools' },
  ];
  reporter.report({
    formulas,
    observed: {
      packages: {
        data: { ...reading, selection: sha256(stableJson({ inventory: true, items })) },
        provider: 'packages',
        status: 'captured',
        summary: '',
      },
    },
    platform: 'darwin',
  });
  const ops = (await plan()).run.map((r) => r.operation);
  expect(ops[1]?.requires).toEqual(['packages.item:brew:tap:example/tools']);
});

test('a current working Homebrew capture permits ordinary package work before inspection arrives', async () => {
  const { inspect, plan, reporter, checkout } = mac();
  reporter.report({
    formulas,
    observed: {
      packages: { data: reading, provider: 'packages', status: 'captured', summary: '' },
    },
    platform: 'darwin',
  });
  const pendingInspection = await plan();
  expect(pendingInspection.run.map(({ operation }) => operation.id)).toEqual([
    'packages.item:brew:formula:hello',
  ]);
  expect(pendingInspection.held).toEqual([]);

  const recipe = join(checkout, 'layers/base/packages.yaml');
  writeFileSync(
    recipe,
    'items: [{manager: brew, name: hello}]\nsetup: {homebrew: {check: "true", apply: "true"}}',
  );
  expect((await plan(true)).run).toEqual([]);
  writeFileSync(recipe, 'items: [{manager: brew, name: hello}]');
  inspect('no');
  expect((await plan(true)).run).toEqual([]);
});
