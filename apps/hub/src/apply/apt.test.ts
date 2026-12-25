import { join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { readRollouts } from '@handspike/engine/fleet/rollouts.js';
import type { PackageObservation } from '@handspike/engine/packages/schema.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { allFormulas, observedPackages, release } from '../rollouts/fixture.js';
import { at, nodeReporter, writeCheckout } from './fixture.js';
import { planNode, planPart } from './plan.js';

// What the Hub plans for apt packages: when it needs sudo (docs/packages.md, "Authorize apt
// changes"), and what an operation may do to the others (docs/packages.md, "apt items").

const node = nodeIdentitySchema.parse('node-a');
type Apt = NonNullable<PackageObservation['apt']>;

const row = (name: string, version: string, candidate = version): Apt['rows'][number] => ({
  architecture: 'arm64',
  candidate,
  declared: true,
  held: false,
  installedByHandspike: false,
  manager: 'apt',
  name,
  outdated: candidate !== version,
  reason: 'direct',
  versions: [version],
});

/** node-a, a client, with the apt packages `items` declares and those it reports. */
async function fleet(
  items: string,
  apt: Partial<Apt>,
  files: Readonly<Record<string, string>> = {},
) {
  const database = openDatabase(join(makeScratchDirectory('hub-apt'), 'hub.db'));
  onTestFinished(() => database.close());
  pairForTest(database, node, at(0));
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ntags: [client]\n',
    'layers/base/packages.yaml': `items: [${items}]\n`,
    ...files,
  });
  nodeReporter(database, node).report({
    formulas: allFormulas,
    observed: await observedPackages(checkout, node, apt),
  });
  const context = { checkout, database, now: () => at(5) };
  const plan = async (startedBy: 'operator' | 'report', sudo = false) => {
    const result = await planNode(context, node, startedBy, { sudo });
    if (result.kind !== 'planned') {
      throw new Error(JSON.stringify(result.refusal));
    }
    return result.plan;
  };
  return { checkout, context, database, plan };
}

const idOf = (name: string) => `packages.item:apt:${name}`;

test.each(['operator', 'report'] as const)(
  'taking an installed package under management needs no sudo in a plan started by the %s',
  async (startedBy) => {
    const { plan } = await fleet('{manager: apt, name: curl}, {manager: apt, name: jq}', {
      rows: [row('curl', '8.14.1-2')],
    });
    const { held, run } = await plan(startedBy);
    expect(run.map(({ operation }) => operation)).toMatchObject([
      { attended: false, id: idOf('curl') },
    ]);
    expect(held).toMatchObject([{ id: idOf('jq'), needsSudo: 'declared' }]);
  },
);

test('an upgrade the declaration allows still needs sudo', async () => {
  const { plan } = await fleet('{manager: apt, name: curl, version: latest}', {
    rows: [row('curl', '8.14.1-2', '8.15.0-1')],
  });
  expect((await plan('operator')).held).toMatchObject([
    { id: idOf('curl'), needsSudo: 'declared' },
  ]);
});

const update = 'fleet/procedures/update.yaml';
const listing = (stage: string, name: string) =>
  `  - {name: ${stage}, on: {tag: client}, rollout: [{package: "apt:${name}"}]}\n`;
const library = (version?: string, more = '') =>
  `{manager: apt, name: library${version === undefined ? '' : `, version: "${version}"`}${more}}`;
const clientItem = '{manager: apt, name: client, version: latest}';
const outdated = { rows: [row('client', '1', '2'), row('library', '18.1', '19')] };

const inputsOf = (plan: { run: readonly { operation: { id: string; inputs: unknown } }[] }) =>
  plan.run.find(({ operation }) => operation.id === idOf('client'))?.operation.inputs;

test.each([
  ['a range', library('>=19 <20')],
  ['latest', library('latest')],
  ['no version', library()],
  ['an absence', library(undefined, ', state: absent')],
])(
  'while a stage holds a package declared with %s, no other package may move it',
  async (_, declared) => {
    const { checkout, database, plan } = await fleet(`${declared}, ${clientItem}`, outdated, {
      [update]: `stages:\n${listing('clients', 'library')}`,
    });
    const before = await plan('operator', true);
    expect(before.held.map(({ id }) => id)).toEqual([idOf('library')]);
    expect(inputsOf(before)).toMatchObject({ aptPeers: [{ name: 'library' }] });
    expect(inputsOf(before)).not.toMatchObject({ aptPeers: [{ within: expect.any(String) }] });
    await release(database, checkout);
    const after = inputsOf(await plan('operator', true));
    expect(after).toEqual(
      declared === library('>=19 <20')
        ? expect.objectContaining({ aptPeers: [{ name: 'library', within: '>=19 <20' }] })
        : expect.not.objectContaining({ aptPeers: expect.anything() }),
    );
  },
);

test.each([
  ['a range', '>=19 <20'],
  ['a pin', '19'],
])('a removal carries the packages a stage holds, one declared with %s too', async (_, version) => {
  const gone = '{manager: apt, name: client, state: absent}';
  const { checkout, database, plan } = await fleet(
    `${library(version)}, {manager: apt, name: other, version: ">=1 <2"}, ${gone}`,
    { ...outdated, removals: [{ name: 'client', others: [] }] },
    { [update]: `stages:\n${listing('clients', 'library')}` },
  );
  expect(inputsOf(await plan('operator', true))).toEqual({
    aptPeers: [{ name: 'library' }],
    manager: 'apt',
    name: 'client',
    state: 'absent',
  });
  // Its own range or pin never stops a removal, only a stage does.
  await release(database, checkout);
  expect(inputsOf(await plan('operator', true))).not.toHaveProperty('aptPeers');
});

test('a held package that already matches, so that it has no operation, stays protected', async () => {
  const item = { manager: 'apt', name: 'library', state: 'present', version: '>=18 <20' } as const;
  const { plan } = await fleet(
    `${library('>=18 <20')}, ${clientItem}`,
    {
      checks: [{ installedByHandspike: true, item, versions: ['18.1'] }],
      rows: [row('client', '1', '2'), row('library', '18.1')],
    },
    { [update]: `stages:\n${listing('clients', 'library')}` },
  );
  const found = await plan('operator', true);
  expect(found.held).toEqual([]);
  expect(inputsOf(found)).toMatchObject({ aptPeers: [{ name: 'library' }] });
  expect(inputsOf(found)).not.toMatchObject({ aptPeers: [{ within: expect.any(String) }] });
});

test('a pinned package a stage holds stays a pin, which nothing else may move', async () => {
  const { plan } = await fleet(`${library('19')}, ${clientItem}`, outdated, {
    [update]: `stages:\n${listing('clients', 'library')}`,
  });
  const inputs = inputsOf(await plan('operator', true));
  expect(inputs).toMatchObject({ aptPins: ['library'] });
  expect(inputs).not.toHaveProperty('aptPeers');
});

test('a stage’s own part may move what it lists, and nothing a later stage lists', async () => {
  const items = `${library('>=19 <20')}, {manager: apt, name: other, version: ">=3 <4"}, ${clientItem}`;
  const { checkout, context } = await fleet(
    items,
    { rows: [...outdated.rows, row('other', '2', '3')] },
    {
      [update]: `stages:\n  - {name: first, on: {tag: client}, rollout: [{package: "apt:client"}, {package: "apt:library"}]}\n${listing('second', 'other')}`,
    },
  );
  const part = await planPart({ ...context, stages: await readRollouts(checkout) }, node, {
    procedure: 'update',
    stage: 'first',
  });
  if (part.kind !== 'planned') {
    throw new Error(JSON.stringify(part));
  }
  expect(inputsOf(part)).toMatchObject({
    aptPeers: [{ name: 'library', within: '>=19 <20' }, { name: 'other' }],
  });
  expect(inputsOf(part)).not.toMatchObject({
    aptPeers: [{}, { within: expect.any(String) }],
  });
});
