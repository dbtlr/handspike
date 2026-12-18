import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describePlan } from '@handspike/api/describe.js';
import { newRunIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import type { JsonValue } from '@handspike/api/json.js';
import { sha256 } from '@handspike/engine/capture/files.js';
import { packageFormula } from '@handspike/engine/formulas/packages.js';
import { scriptDigest } from '@handspike/engine/formulas/scripts.js';
import { defaultSetup } from '@handspike/engine/packages/setup.js';
import { stableJson } from '@handspike/engine/settings/values.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { test, expect, onTestFinished } from 'vite-plus/test';

import { nodeCredentials } from '../database/credentials.js';
import { inventoryRecorder } from '../database/inventory.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { runStore } from '../database/runs.js';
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
  { name: 'packages.item', version: 2 },
  { name: 'scripts.step', version: 1 },
  { name: 'files.link', version: 1 },
];

function mac() {
  return fleetNode('darwin', 'items: [{manager: brew, name: hello}]');
}

function fleetNode(os: 'darwin' | 'debian', packages: string) {
  const node = nodeIdentitySchema.parse('node-a');
  const database = openDatabase(join(makeScratchDirectory('packages-'), 'hub.db'));
  onTestFinished(() => database.close());
  const credentials = nodeCredentials(database);
  pairForTest(database, node, at(0));
  const agent = credentials.pairingHashes(node)!.agentCredentialSha256;
  const reporter = nodeReporter(database, node);
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': `name: node-a\nos: ${os}\n`,
    'layers/base/packages.yaml': packages,
  });
  const publish = inventoryRecorder(database, () => at(4));
  let sequence = 0;
  function inspect(brew: 'yes' | 'no', tools: 'yes' | 'no' = 'yes', software: string[] = []) {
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
        platform: os === 'darwin' ? 'Darwin' : 'Linux',
        release: '15',
        software: software.map((path) => ({ kind: 'executable', path })),
      },
      sequence: ++sequence,
    });
  }
  const fail = () => publish(agent, { inventory: null, sequence: ++sequence });
  const plan = async (sudo = false, startedBy: 'operator' | 'report' = 'operator') => {
    const result = await planNode({ checkout, database, now: () => at(5) }, node, startedBy, {
      sudo,
    });
    if (result.kind !== 'planned') {
      throw new Error(JSON.stringify(result));
    }
    return result.plan;
  };
  return { checkout, database, fail, inspect, node, plan, reporter };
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

const node22 = { manager: 'mise', name: 'node', state: 'present', version: '22' };
const miseRecipe = 'items: [{manager: mise, name: node, version: "22"}]';
const bothRecipe =
  'items: [{manager: brew, name: hello}, {manager: mise, name: node, version: "22"}]';

/** The mise part of a package capture under the selection of `node22`. */
const miseReading = (installed: boolean) => ({
  checks: [],
  installed,
  markers: [],
  rows: [],
  selection: sha256(stableJson({ inventory: true, mise: [node22] })),
  tools: [],
  writable: true,
});

/** A Linux package capture: no Homebrew, and the mise part when the Agent reports mise. */
const linuxReading = (mise?: ReturnType<typeof miseReading>) => ({
  checks: [],
  installed: false,
  markers: [],
  otherOwner: false,
  rows: [],
  selection: sha256(stableJson({ inventory: true, items: [] })),
  writable: false,
  ...(mise ? { mise } : {}),
});

const captured = (data: JsonValue) => ({
  packages: { data, provider: 'packages', status: 'captured', summary: '' },
});

const ids = (rows: readonly { operation: { id: string } }[]) => rows.map((r) => r.operation.id);
const reasons = (held: readonly { id: string; reason: object }[]) =>
  held.map(({ id, reason }) => ({ id, reason }));

test('on Linux the mise setup step runs before mise items, without sudo', async () => {
  const { inspect, plan, reporter } = fleetNode('debian', miseRecipe);
  inspect('no', 'yes', ['/usr/bin/git']);
  reporter.report({ formulas, observed: captured(linuxReading(miseReading(false))) });
  const result = await plan();
  expect(ids(result.run)).toEqual(['scripts.step:packages.mise', 'packages.item:mise:node']);
  expect(result.run[1]?.operation.requires).toEqual(['scripts.step:packages.mise']);
  expect(result.run.some((r) => r.needsSudo)).toBe(false);
  expect(result.held).toEqual([]);
});

test("on a Mac, mise items follow the mise step and none of Homebrew's steps or holds", async () => {
  const { inspect, plan, reporter } = fleetNode('darwin', bothRecipe);
  inspect('no', 'no');
  reporter.report({
    formulas,
    observed: captured({
      ...reading,
      installed: false,
      mise: miseReading(false),
      otherOwner: false,
      writable: false,
    }),
    platform: 'darwin',
  });
  const result = await plan();
  expect(ids(result.run)).toEqual(['scripts.step:packages.mise', 'packages.item:mise:node']);
  expect(result.run[1]?.operation.requires).toEqual(['scripts.step:packages.mise']);
  expect(result.held.map((h) => h.id)).toEqual([
    'scripts.step:packages.xcode',
    'scripts.step:packages.homebrew',
    'packages.item:brew:formula:hello',
  ]);
});

test('a mise found in a known folder needs no setup step', async () => {
  const { inspect, plan, reporter } = fleetNode('debian', miseRecipe);
  inspect('no');
  reporter.report({ formulas, observed: captured(linuxReading(miseReading(true))) });
  expect(ids((await plan()).run)).toEqual(['packages.item:mise:node']);
});

test('a mise the inventory lists in a known folder, before the capture sees it, needs no hold', async () => {
  const { inspect, plan, reporter } = fleetNode('debian', miseRecipe);
  inspect('no', 'yes', ['/home/user/.local/bin/mise']);
  reporter.report({ formulas, observed: captured(linuxReading(miseReading(false))) });
  const result = await plan();
  expect(ids(result.run)).toEqual(['scripts.step:packages.mise', 'packages.item:mise:node']);
  expect(result.held).toEqual([]);
});

test('a mise outside the known folders holds the step and the items and names its path', async () => {
  const { inspect, plan, reporter } = fleetNode('debian', miseRecipe);
  inspect('no', 'yes', ['/home/user/bin/mise']);
  reporter.report({ formulas, observed: captured(linuxReading(miseReading(false))) });
  const result = await plan();
  expect(result.run).toEqual([]);
  expect(reasons(result.held)).toEqual([
    {
      id: 'scripts.step:packages.mise',
      reason: { kind: 'requires-held', operation: 'packages:mise:elsewhere:/home/user/bin/mise' },
    },
    {
      id: 'packages.item:mise:node',
      reason: { kind: 'requires-held', operation: 'packages:mise:elsewhere:/home/user/bin/mise' },
    },
  ]);
  expect(describePlan(planView(result)).join('\n')).toContain(
    'mise is installed at /home/user/bin/mise',
  );
});

test('a missing or failed inventory holds the mise step and the items', async () => {
  const { fail, inspect, plan, reporter } = fleetNode('debian', miseRecipe);
  reporter.report({ formulas, observed: captured(linuxReading(miseReading(false))) });
  const missing = await plan();
  expect(missing.run).toEqual([]);
  expect(missing.held.map((h) => h.reason)).toEqual([
    { kind: 'requires-held', operation: 'a current inventory' },
    { kind: 'requires-held', operation: 'a current inventory' },
  ]);
  inspect('no');
  expect(ids((await plan()).run)).toEqual([
    'scripts.step:packages.mise',
    'packages.item:mise:node',
  ]);
  fail();
  expect((await plan()).run).toEqual([]);
});

test('an Agent that reports no mise holds mise work and leaves Homebrew work alone', async () => {
  const darwin = fleetNode('darwin', bothRecipe);
  darwin.inspect('yes');
  darwin.reporter.report({ formulas, observed: captured(reading), platform: 'darwin' });
  const result = await darwin.plan();
  expect(ids(result.run)).toEqual(['packages.item:brew:formula:hello']);
  const waiting = { kind: 'requires-held', operation: 'an Agent that reports mise' };
  expect(reasons(result.held)).toEqual([
    { id: 'scripts.step:packages.mise', reason: waiting },
    { id: 'packages.item:mise:node', reason: waiting },
  ]);
  const linux = fleetNode('debian', miseRecipe);
  linux.inspect('no');
  linux.reporter.report({
    formulas,
    observed: { packages: { provider: 'packages', status: 'skipped', summary: 'not macOS' } },
  });
  const skipped = await linux.plan();
  expect(skipped.run).toEqual([]);
  expect(skipped.held.map((h) => h.reason)).toEqual([waiting, waiting]);
});

test('the mise setup step stays monitored after mise is found', async () => {
  const { inspect, plan, reporter } = fleetNode('debian', miseRecipe);
  inspect('no');
  const { elevation: _user, ...step } = defaultSetup().mise;
  reporter.report({
    formulas,
    observed: {
      ...captured(linuxReading(miseReading(true))),
      scripts: {
        data: {
          steps: [
            { digest: scriptDigest(step), status: 'settled', thing: 'scripts.step:packages.mise' },
          ],
        },
        provider: 'scripts',
        status: 'captured',
        summary: '',
      },
    },
  });
  expect(ids((await plan()).run)).toEqual(['packages.item:mise:node']);
});

const curl = { manager: 'apt', name: 'curl', state: 'present' };
const aptRecipe = 'items: [{manager: apt, name: curl}]';

/** The apt part of a package capture under the selection of `curl`, with curl not installed. */
const aptReading = (installed = true) => ({
  checks: [],
  held: [],
  installed,
  interrupted: false,
  markers: [],
  refreshedAt: installed ? at(0) : null,
  removals: [],
  rows: [],
  selection: sha256(stableJson({ apt: [curl], inventory: true })),
});

const linuxAptReading = (apt?: ReturnType<typeof aptReading>) => ({
  ...linuxReading(),
  ...(apt ? { apt } : {}),
});

test('under the default apt.elevation an apt change is a declared need for sudo, held until authorized', async () => {
  const { plan, reporter } = fleetNode('debian', aptRecipe);
  reporter.report({ formulas, observed: captured(linuxAptReading(aptReading())) });
  const held = await plan();
  expect(held.run).toEqual([]);
  expect(held.held).toEqual([
    {
      checkAs: 'user',
      description: 'install apt curl',
      elevation: 'sudo',
      id: 'packages.item:apt:curl',
      needsSudo: 'declared',
      reason: { kind: 'attended' },
    },
  ]);
  expect(planView(held).next).toBe('handspike apply --sudo-stdin --yes');
  const authorized = await plan(true);
  expect(authorized.held).toEqual([]);
  expect(authorized.run).toMatchObject([
    {
      checkAs: 'user',
      elevation: 'sudo',
      needsSudo: 'declared',
      operation: { attended: true, id: 'packages.item:apt:curl' },
    },
  ]);
});

test('with apt.elevation user an apt change needs no authorization, and a report sends it', async () => {
  const { plan, reporter } = fleetNode('debian', `${aptRecipe}\napt: {elevation: user}`);
  reporter.report({ formulas, observed: captured(linuxAptReading(aptReading())) });
  const result = await plan(false, 'report');
  expect(result.held).toEqual([]);
  expect(result.run).toEqual([
    {
      again: undefined,
      changes: [
        { action: 'install', detail: 'install apt curl', item: 'curl', provider: 'packages' },
      ],
      checkAs: 'user',
      description: 'install apt curl',
      elevation: 'user',
      needsFacts: undefined,
      needsSudo: undefined,
      operation: expect.objectContaining({ attended: false, id: 'packages.item:apt:curl' }),
    },
  ]);
});

test('under apt.elevation user, a change that asked for a password is held as a discovered need', async () => {
  const { database, node, plan, reporter } = fleetNode(
    'debian',
    `${aptRecipe}\napt: {elevation: user}`,
  );
  reporter.report({ formulas, observed: captured(linuxAptReading(aptReading())) });
  const [sent] = (await plan()).run;
  const run = newRunIdentity();
  runStore(database).recordPending(node, run, reporter.log, [sent!.operation], at(1), false);
  reporter.report({
    extra: [
      { kind: 'run', payload: { event: 'accepted', operations: [sent!.operation.id], run } },
      { kind: 'operation', payload: { operation: sent!.operation.id, run, status: 'working' } },
      {
        kind: 'operation',
        payload: {
          detail: 'needs sudo',
          operation: sent!.operation.id,
          reason: 'needs-sudo',
          run,
          status: 'failed',
        },
      },
      { kind: 'run', payload: { event: 'ended', run } },
    ],
    formulas,
    observed: captured(linuxAptReading(aptReading())),
  });
  expect((await plan()).held).toMatchObject([
    { elevation: 'user', id: 'packages.item:apt:curl', needsSudo: 'discovered' },
  ]);
});

test('an Agent that reports no apt holds apt work, even with sudo', async () => {
  const { plan, reporter } = fleetNode('debian', aptRecipe);
  reporter.report({ formulas, observed: captured(linuxAptReading()) });
  const result = await plan(true);
  expect(result.run).toEqual([]);
  expect(reasons(result.held)).toEqual([
    {
      id: 'packages.item:apt:curl',
      reason: { kind: 'requires-held', operation: 'an Agent that reports apt' },
    },
  ]);
  expect(describePlan(planView(result)).join('\n')).toContain('the Agent does not report apt yet');
});

test('on a Mac, apt items are held as apt not present, apart from Homebrew’s setup holds', async () => {
  const { inspect, plan, reporter } = fleetNode(
    'darwin',
    'items: [{manager: brew, name: hello}, {manager: apt, name: curl}]',
  );
  inspect('no', 'no');
  reporter.report({
    formulas,
    observed: captured({
      ...reading,
      apt: aptReading(false),
      selection: sha256(stableJson({ inventory: true, items: [hello] })),
    }),
    platform: 'darwin',
  });
  const result = await plan(true);
  const apt = result.held.find((entry) => entry.id === 'packages.item:apt:curl');
  expect(apt?.reason).toEqual({ kind: 'requires-held', operation: 'packages:apt:not-present' });
  expect(describePlan(planView(result)).join('\n')).toContain('apt is not present on this Node');
});

test('a peer with package formula 1 cannot receive new package work even with sudo approval', async () => {
  const { plan, reporter } = fleetNode('debian', aptRecipe);
  reporter.report({
    formulas: [{ name: 'packages.item', version: 1 }],
    observed: captured(linuxAptReading(aptReading())),
  });
  const view = await plan(true);
  expect(view.run).toEqual([]);
  expect(view.held).toMatchObject([
    { id: 'packages.item:apt:curl', reason: { kind: 'formula-not-held', version: 2 } },
  ]);
});

test('an operator can replace the schedule and opt in while package work waits, but a report cannot', async () => {
  const { plan, reporter, checkout } = fleetNode(
    'debian',
    'mise: {minimumReleaseAge: 7d}\nitems: [{manager: mise, name: node, version: "22", autoUpdate: true}]',
  );
  writeFileSync(
    join(checkout, 'fleet/hosts/node-a.yaml'),
    'name: node-a\nos: debian\npackageUpdateInterval: 3600\n',
  );
  const seen = {
    observed: {
      packages: { data: reading, provider: 'packages', status: 'captured', summary: '' },
    },
    platform: 'linux',
  } as const;
  reporter.report({ ...seen, formulas });
  expect((await plan()).held).toContainEqual(
    expect.objectContaining({
      id: 'packages.updates:policy',
      reason: { formula: 'packages.updates', kind: 'formula-not-held', version: 1 },
    }),
  );
  reporter.report({
    ...seen,
    formulas: [
      { name: 'packages.item', version: 1 },
      { name: 'packages.updates', version: 1 },
    ],
  });
  expect((await plan()).held).toContainEqual(
    expect.objectContaining({
      id: 'packages.updates:policy',
      reason: { formula: 'packages.item', kind: 'formula-not-held', version: 2 },
    }),
  );
  reporter.report({ ...seen, formulas: [...formulas, { name: 'packages.updates', version: 1 }] });
  const proposed = await plan();
  expect(proposed.run.map((r) => r.operation.inputs)).toEqual([
    {
      aptElevation: 'sudo',
      intervalSeconds: 3600,
      itemFormulaVersion: packageFormula.version,
      items: [
        {
          autoUpdate: true,
          manager: 'mise',
          name: 'node',
          options: { minimumReleaseAge: '7d' },
          state: 'present',
          version: '22',
        },
      ],
    },
  ]);
  expect(describePlan(planView(proposed)).join(' ')).toMatch(/automatic.*node.*22.*7d/);
  const catchup = await plan(false, 'report');
  expect(catchup.run).toEqual([]);
  expect(describePlan(planView(catchup)).join(' ')).toContain('apply again');

  // An older package adapter cannot use the new grant, but must still be able to revoke it.
  writeFileSync(join(checkout, 'layers/base/packages.yaml'), 'inventory: false\n');
  reporter.report({
    ...seen,
    formulas: [{ name: 'packages.updates', version: 1 }],
    observed: {
      packages: { ...seen.observed.packages, data: { ...reading, updatePolicy: 'a'.repeat(64) } },
    },
  });
  expect((await plan()).run).toMatchObject([
    { operation: { id: 'packages.updates:policy', inputs: { items: [] } } },
  ]);
});

test('catch-up holds a new pin with its undelivered policy but still sends unrelated work', async () => {
  const pin = { manager: 'mise', name: 'node', state: 'present', version: '18.1.0' };
  const { checkout, inspect, plan, reporter } = fleetNode(
    'debian',
    'items: [{manager: mise, name: node, version: "18.1.0"}]',
  );
  writeFileSync(join(checkout, 'layers/base/files.yaml'), '"~/link": {link: "~/target"}');
  inspect('no');
  const mise = {
    ...miseReading(true),
    selection: sha256(stableJson({ inventory: true, mise: [pin] })),
  };
  const supported = [...formulas, { name: 'packages.updates', version: 1 }];
  reporter.report({
    formulas: supported,
    observed: captured({ ...linuxReading(mise), updatePolicy: 'a'.repeat(64) }),
  });
  expect(ids((await plan()).run)).toEqual([
    'packages.updates:policy',
    'files.link:~/link',
    'packages.item:mise:node',
  ]);
  const report = await plan(false, 'report');
  expect(ids(report.run)).toEqual(['files.link:~/link']);
  expect(report.held).toContainEqual(
    expect.objectContaining({
      id: 'packages.item:mise:node',
      reason: { kind: 'requires-held', operation: 'packages.updates:policy' },
    }),
  );

  reporter.report({ formulas: supported, observed: captured(linuxReading(mise)) });
  expect(ids((await plan(false, 'report')).run)).toContain('packages.item:mise:node');
});

test('a fleet can mark a package change, even when apt has standing permission', async () => {
  const { plan, reporter } = fleetNode(
    'debian',
    'items: [{manager: apt, name: curl, changesNetwork: true}]\napt: {elevation: user}',
  );
  reporter.report({ formulas, observed: captured(linuxAptReading(aptReading())) });
  expect((await plan()).run[0]?.operation).toMatchObject({
    attended: true,
    barrier: true,
    network: 'agent',
  });
  expect((await plan(false, 'report')).held[0]).toMatchObject({
    network: 'agent',
    reason: { kind: 'attended' },
  });
});

test('a named apt firewall requires network checks even with standing sudo and an explicit false marker', async () => {
  const { plan, reporter } = fleetNode(
    'debian',
    'items: [{manager: apt, name: ufw, changesNetwork: false}]\napt: {elevation: user}',
  );
  const selection = sha256(stableJson({ apt: [{ ...curl, name: 'ufw' }], inventory: true }));
  reporter.report({
    formulas,
    observed: captured(linuxAptReading({ ...aptReading(), selection })),
  });
  expect((await plan()).run[0]?.operation).toMatchObject({
    attended: true,
    barrier: true,
    network: 'agent',
  });
  expect((await plan(false, 'report')).held[0]?.reason).toEqual({ kind: 'attended' });
});

test('a Homebrew VPN cask without a recipe marker requires fresh network checks', async () => {
  const { inspect, plan, reporter } = fleetNode(
    'darwin',
    'items: [{manager: brew, name: tunnelblick, options: {kind: cask}}]',
  );
  inspect('yes');
  const item = { ...hello, kind: 'cask', name: 'tunnelblick' };
  const selection = sha256(stableJson({ inventory: true, items: [item] }));
  reporter.report({ formulas, observed: captured({ ...reading, selection }), platform: 'darwin' });
  expect((await plan()).run[0]?.operation).toMatchObject({
    attended: true,
    barrier: true,
    network: 'agent',
  });
});
