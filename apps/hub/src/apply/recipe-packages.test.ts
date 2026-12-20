import { join } from 'node:path';

import { describePlan } from '@handspike/api/describe.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { JsonValue } from '@handspike/api/json.js';
import { planViewSchema } from '@handspike/api/requests.js';
import { sha256 } from '@handspike/engine/capture/files.js';
import { handspikeMiseFile } from '@handspike/engine/packages/mise.js';
import { stableJson } from '@handspike/engine/settings/values.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { nodeCredentials } from '../database/credentials.js';
import { inventoryRecorder } from '../database/inventory.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { at, nodeReporter, writeCheckout } from './fixture.js';
import { planNode, planView } from './plan.js';

// A recipe's package reaches the plan as an ordinary package operation. A step that takes a
// reference requiring it waits for that operation, and the plan says why.

const recipes = `recipes:
  node-runtime:
    inputs: [version]
    packages:
      node: {manager: mise, name: node, version: "\${version}"}
    expose:
      runtime: {value: "node@\${version}", requires: [node]}
  service:
    inputs: [runtime]
    steps:
      start:
        inputs: {RUNTIME: "\${runtime}"}
        check: 'systemctl is-active web'
        apply: 'systemctl start web'
  tools:
    packages:
      curl: {manager: apt, name: curl}
    expose:
      ready: {value: ok, requires: [curl]}
  nested:
    inputs: [version]
    use:
      runtime: {recipe: node-runtime, with: {version: "\${version}"}}
      web: {recipe: service, with: {runtime: {ref: runtime.runtime}}}
`;

const forms = {
  added: `use:
  runtime:
    recipe: node-runtime
    with: {version: "22"}
    compose:
      web: {recipe: service, with: {runtime: {ref: runtime}}}
`,
  nested: 'use:\n  site: {recipe: nested, with: {version: "22"}}\n',
};
const startOf = { added: 'runtime.web.start', nested: 'site.web.start' };

const formulas = [
  { name: 'packages.item', version: 2 },
  { name: 'scripts.step', version: 2 },
  { name: 'scripts.outputs', version: 1 },
];
const node22 = { manager: 'mise', name: 'node', state: 'present', version: '22' };
const nodeOp = 'packages.item:mise:node';

function fleetNode(uses: string, extra: Record<string, string> = {}) {
  const node = nodeIdentitySchema.parse('node-a');
  const database = openDatabase(join(makeScratchDirectory('recipe-packages-'), 'hub.db'));
  onTestFinished(() => database.close());
  pairForTest(database, node, at(0));
  const agent = nodeCredentials(database).pairingHashes(node)!.agentCredentialSha256;
  const reporter = nodeReporter(database, node);
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
    'layers/base/recipes.yaml': `${recipes}${uses}`,
    ...extra,
  });
  const publish = inventoryRecorder(database, () => at(4));
  let sequence = 0;
  const inspect = (software: string[] = ['/usr/bin/git']) =>
    publish(agent, {
      inventory: {
        account: 'user',
        architecture: 'arm64',
        collectedAt: at(1),
        cores: 2,
        cpu: 'arm64',
        disks: [],
        facts: { git: { status: 'yes' }, homebrew: { status: 'no' } },
        groups: [],
        issues: [],
        locations: [],
        memoryBytes: 2048,
        platform: 'Linux',
        release: '15',
        software: software.map((path) => ({ kind: 'executable', path })),
      },
      sequence: ++sequence,
    });
  const plan = async (sudo = false) => {
    const result = await planNode({ checkout, database, now: () => at(5) }, node, 'operator', {
      sudo,
    });
    if (result.kind !== 'planned') {
      throw new Error(JSON.stringify(result));
    }
    return result.plan;
  };
  return { inspect, plan, reporter };
}

/**
 * A Linux package capture. Its mise part has mise present with node installed within its bounds
 * (`installed`), mise present without node (`missing`), mise absent (`none`), or is left out.
 */
const reading = (
  state: 'installed' | 'missing' | 'none' | 'unreported',
  apt?: JsonValue,
): JsonValue => {
  const data: Record<string, JsonValue> = {
    checks: [],
    installed: false,
    markers: [],
    otherOwner: false,
    rows: [],
    selection: sha256(stableJson({ inventory: true, items: [] })),
    writable: false,
  };
  if (state !== 'unreported') {
    data.mise = miseReading(state);
  }
  if (apt) {
    data.apt = apt;
  }
  return data;
};

const miseReading = (state: 'installed' | 'missing' | 'none'): JsonValue => {
  const installed = state === 'installed';
  return {
    checks: installed ? [{ installedByHandspike: true, item: node22, versions: ['22.4.1'] }] : [],
    installed: state !== 'none',
    markers: [],
    rows: installed
      ? [
          {
            declared: true,
            installedByHandspike: true,
            manager: 'mise',
            name: 'node',
            outdated: false,
            reason: 'direct',
            versions: ['22.4.1'],
          },
        ]
      : [],
    selection: sha256(stableJson({ inventory: true, mise: [node22] })),
    tools: installed
      ? [
          {
            files: [handspikeMiseFile],
            met: true,
            name: 'node',
            prunable: [],
            requested: '22',
            source: handspikeMiseFile,
          },
        ]
      : [],
    writable: true,
  };
};

const captured = (data: JsonValue) => ({
  packages: { data, provider: 'packages', status: 'captured', summary: '' },
});

const ids = (rows: readonly { operation: { id: string } }[]) => rows.map((row) => row.operation.id);
const step = (form: keyof typeof forms) => `scripts.step:${startOf[form]}`;

for (const form of ['nested', 'added'] as const) {
  test(`${form}: a missing package runs setup, the package and the step in one run`, async () => {
    const { inspect, plan, reporter } = fleetNode(forms[form]);
    inspect();
    reporter.report({ formulas, observed: captured(reading('none')) });
    const result = await plan();
    expect(result.held).toEqual([]);
    const requires = Object.fromEntries(
      result.run.map(({ operation }) => [operation.id, operation.requires]),
    );
    expect(requires).toEqual(
      Object.fromEntries([
        ['scripts.step:packages.mise', []],
        [nodeOp, ['scripts.step:packages.mise']],
        [step(form), [nodeOp]],
      ]),
    );
  });

  test(`${form}: an installed package leaves only the step, which plans normally`, async () => {
    const { inspect, plan, reporter } = fleetNode(forms[form]);
    inspect();
    reporter.report({ formulas, observed: captured(reading('installed')) });
    const result = await plan();
    expect(result.held).toEqual([]);
    expect(result.run.map(({ operation }) => [operation.id, operation.requires])).toEqual([
      [step(form), []],
    ]);
  });
}

test('the plan names the package, every place that declares it and the references the step waits through', async () => {
  const { inspect, plan, reporter } = fleetNode(forms.added);
  inspect();
  reporter.report({ formulas, observed: captured(reading('none')) });
  const view = planViewSchema.parse(planView(await plan()));
  const byId = new Map(view.run.map((each) => [each.operation.id, each]));
  expect(byId.get(nodeOp)?.trace).toEqual({
    at: 'recipes.node-runtime.packages.node',
    requires: [],
    uses: [{ at: 'use.runtime', recipe: 'node-runtime', recipeScopes: ['base'], scopes: ['base'] }],
  });
  expect(byId.get(step('added'))?.trace?.requires).toEqual([
    {
      kind: 'package',
      step: 'mise:node',
      through: ['recipes.node-runtime.expose.runtime', 'use.runtime.compose.web.with.runtime'],
    },
  ]);
  const text = describePlan(view).join('\n');
  expect(text).toContain(
    '    waits for package mise:node through recipes.node-runtime.expose.runtime › use.runtime.compose.web.with.runtime',
  );
  expect(text).toContain('at recipes.node-runtime.packages.node');
  // The trace names places. The version stays out of it.
  expect(JSON.stringify(view.run.map(({ trace }) => trace))).not.toContain('22');
});

test('uses and packages.yaml that declare one package identically are all named in its trace', async () => {
  const { inspect, plan, reporter } = fleetNode(
    `use:
  one: {recipe: node-runtime, with: {version: "22"}}
  two: {recipe: node-runtime, with: {version: "22"}}
`,
    { 'layers/base/packages.yaml': 'items: [{manager: mise, name: node, version: "22"}]\n' },
  );
  inspect();
  reporter.report({ formulas, observed: captured(reading('missing')) });
  const view = planViewSchema.parse(planView(await plan()));
  const trace = view.run.find((each) => each.operation.id === nodeOp)?.trace;
  expect(trace?.uses.map(({ at: use }) => use)).toEqual(['use.one']);
  expect(trace?.also?.map(({ at: use }) => use)).toEqual(['recipes.node-runtime.packages.node']);
  expect(trace?.also?.[0]?.uses.map(({ at: use }) => use)).toEqual(['use.two']);
  expect(trace?.declaredIn).toEqual(['base']);
  expect(view.run.filter((each) => each.operation.id === nodeOp)).toHaveLength(1);
  expect(describePlan(view).join('\n')).toContain('also declared in packages.yaml in base');
});

test('a package the plan cannot judge holds the step, and the plan names the package', async () => {
  const { plan, reporter } = fleetNode(forms.added);
  reporter.report({ formulas, observed: captured(reading('none')) });
  const result = await plan();
  expect(result.run).toEqual([]);
  const noInventory = { kind: 'requires-held', operation: 'a current inventory' };
  expect(result.held.map(({ id, reason }) => [id, reason])).toEqual([
    [step('added'), { kind: 'requires-held', operation: nodeOp }],
    ['scripts.step:packages.mise', noInventory],
    [nodeOp, noInventory],
  ]);
  const text = describePlan(planView(result)).join('\n');
  expect(text).toContain('the Hub has no current inventory of the Node');
  expect(text).toContain(`it requires ${nodeOp}, which is held`);
});

test('an install held for sudo holds the step that waits for it', async () => {
  const { plan, reporter } = fleetNode(
    `use:
  tools: {recipe: tools}
  web:
    recipe: service
    with: {runtime: {ref: tools.ready}}
`,
  );
  reporter.report({
    formulas,
    observed: captured(
      reading('unreported', {
        checks: [],
        held: [],
        installed: true,
        interrupted: false,
        markers: [],
        refreshedAt: at(0),
        removals: [],
        rows: [],
        selection: sha256(
          stableJson({
            apt: [{ manager: 'apt', name: 'curl', state: 'present' }],
            inventory: true,
          }),
        ),
      }),
    ),
  });
  const held = await plan();
  expect(Object.fromEntries(held.held.map(({ id, reason }) => [id, reason]))).toEqual({
    'packages.item:apt:curl': { kind: 'attended' },
    'scripts.step:web.start': { kind: 'requires-held', operation: 'packages.item:apt:curl' },
  });
  expect(held.run).toEqual([]);
  const released = await plan(true);
  expect(released.held).toEqual([]);
  expect(ids(released.run).toSorted()).toEqual([
    'packages.item:apt:curl',
    'scripts.step:web.start',
  ]);
  expect(
    released.run.find((each) => each.operation.id === 'scripts.step:web.start')?.operation.requires,
  ).toEqual(['packages.item:apt:curl']);
});

test('a configuration with no recipe packages plans as before', async () => {
  const { inspect, plan, reporter } = fleetNode(
    'use:\n  web: {recipe: service, with: {runtime: x}}\n',
  );
  inspect();
  reporter.report({ formulas, observed: {} });
  const result = await plan();
  expect(result.held).toEqual([]);
  expect(ids(result.run)).toEqual(['scripts.step:web.start']);
  expect(result.run[0]?.operation.requires).toEqual([]);
});
