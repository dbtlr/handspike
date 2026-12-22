import type { Database } from 'bun:sqlite';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describePlan, describePlanRefusal } from '@handspike/api/describe.js';
import { newRunIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import type { RunOperation } from '@handspike/api/run.js';
import { sha256 } from '@handspike/engine/capture/files.js';
import type { Formula } from '@handspike/engine/formula/formula.js';
import { builtInFormulas } from '@handspike/engine/formulas/index.js';
import { jobDigest } from '@handspike/engine/jobs/schema.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { nodeCredentials } from '../database/credentials.js';
import { inventoryRecorder } from '../database/inventory.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { runStore } from '../database/runs.js';
import { sshRoutes } from '../database/ssh-routes.js';
import { stateMoved } from './apply.js';
import { planDigest } from './digest.js';
import { at, nodeACheckout, nodeReporter, writeCheckout } from './fixture.js';
import { holdBack, isAttended, nothingLeftToDo, planNode, planView } from './plan.js';
import type { HoldReason, NodePlan, PlanOutcome } from './plan.js';
import { hasOpenRootWork } from './standing-sudo.js';

const nodeA = nodeIdentitySchema.parse('node-a');
let database: Database;

beforeEach(() => {
  database = openDatabase(join(makeScratchDirectory('hub-plan'), 'hub.db'));
  pairForTest(database, nodeA, at(0));
});

afterEach(() => {
  database.close();
});

const plan = (
  checkout: string,
  startedBy: 'operator' | 'report' = 'operator',
  formulas?: ReadonlyMap<string, Formula>,
): Promise<PlanOutcome> =>
  planNode(
    { checkout, database, now: () => at(5), ...(formulas === undefined ? {} : { formulas }) },
    nodeA,
    startedBy,
  );

const planned = async (...args: Parameters<typeof plan>): Promise<NodePlan> => {
  const outcome = await plan(...args);
  if (outcome.kind !== 'planned') {
    throw new Error(`Refused: ${JSON.stringify(outcome.refusal)}`);
  }
  return outcome.plan;
};

const refusal = async (...args: Parameters<typeof plan>) => {
  const outcome = await plan(...args);
  return outcome.kind === 'refused' ? outcome.refusal : undefined;
};

test('plans a file the Node lacks as one change and one operation, with a description', async () => {
  nodeReporter(database, nodeA).report();
  const result = await planned(nodeACheckout({ '.zshrc': 'export A=1\n' }));
  expect(result.node).toBe(nodeA);
  expect(result.plannedAt).toBe(at(5));
  expect(result.basis.sequence).toBeGreaterThan(0);
  expect(result.changes).toEqual([
    expect.objectContaining({ action: 'install', item: '~/.zshrc', provider: 'files' }),
  ]);
  expect(result.cannotApply).toEqual([]);
  expect(result.run.map((each) => each.operation.formula)).toEqual(['files.file']);
  expect(result.run[0]?.description.length).toBeGreaterThan(0);
  expect(result.run[0]?.operation).toMatchObject({ attended: false, barrier: false });
  expect(result.held).toEqual([]);
});

test('a plan carries no change input or file text', async () => {
  nodeReporter(database, nodeA).report();
  const result = await planned(nodeACheckout({ '.zshrc': 'export SECRET_MARKER=1\n' }));
  expect(JSON.stringify(result.changes)).not.toContain('SECRET_MARKER');
  expect(JSON.stringify(result.run.map((each) => each.description))).not.toContain('SECRET_MARKER');
});

test('a Node whose files match has nothing to do', async () => {
  nodeReporter(database, nodeA).report({
    observed: {
      files: {
        data: { files: [] },
        provider: 'files',
        status: 'captured',
        summary: 'no files',
      },
    },
  });
  const result = await planned(nodeACheckout());
  expect(nothingLeftToDo(result)).toBe(true);
});

test('refuses a Node the checkout does not declare', async () => {
  nodeReporter(database, nodeA).report();
  const checkout = nodeACheckout();
  const result = await planNode(
    { checkout, database, now: () => at(5) },
    nodeIdentitySchema.parse('node-b'),
    'operator',
  );
  expect(result.kind === 'refused' && result.refusal.kind).toBe('not-declared');
});

test('refuses a Node that never reported', async () => {
  expect(await refusal(nodeACheckout())).toEqual({ kind: 'never-reported' });
});

test('refuses a Node whose report named no home', async () => {
  nodeReporter(database, nodeA).report({ home: null });
  expect(await refusal(nodeACheckout())).toEqual({ kind: 'no-home' });
});

test('refuses a platform that is not the declared operating system', async () => {
  nodeReporter(database, nodeA).report({ platform: 'darwin' });
  const result = await refusal(nodeACheckout());
  expect(result).toEqual({ declared: 'debian', kind: 'platform-mismatch', reported: 'darwin' });
  expect(describePlanRefusal(result!, nodeA)).toContain('reports darwin, declares debian');
});

test('refuses a state that lacks a provider’s result, naming it', async () => {
  const reporter = nodeReporter(database, nodeA);
  reporter.report();
  // A new log resets the state to nothing: the Node's current log holds none yet.
  database.query('UPDATE node_state SET state = ? WHERE node = ?').run('{}', nodeA);
  const result = await refusal(nodeACheckout());
  expect(result?.kind).toBe('state-incomplete');
  expect(result?.kind === 'state-incomplete' && result.missing).toContain('files');
});

test('refuses a state it cannot read', async () => {
  nodeReporter(database, nodeA).report();
  database
    .query('UPDATE node_state SET state = ? WHERE node = ?')
    .run(JSON.stringify({ files: 'nonsense' }), nodeA);
  expect((await refusal(nodeACheckout()))?.kind).toBe('state-unreadable');
});

test('a configuration that does not read is a planning failure', async () => {
  nodeReporter(database, nodeA).report();
  const checkout = nodeACheckout();
  mkdirSync(join(checkout, 'layers/base'), { recursive: true });
  writeFileSync(join(checkout, 'layers/base/workspaces.yaml'), 'root: [unclosed\n');
  expect((await refusal(checkout))?.kind).toBe('planning-failed');
});

// A formula map in which files.file needs sudo.
const sudoFiles: ReadonlyMap<string, Formula> = new Map(
  [...builtInFormulas].map(([name, formula]): [string, Formula] => [
    name,
    name === 'files.file' ? { ...formula, privilege: 'sudo' } : formula,
  ]),
);

test('an attended operation is sent in an operator’s plan, marked attended', async () => {
  nodeReporter(database, nodeA).report();
  const result = await planned(nodeACheckout({ '.zshrc': 'a\n' }), 'operator', sudoFiles);
  expect(result.run).toHaveLength(1);
  expect(result.run[0]?.operation.attended).toBe(true);
  expect(result.held).toEqual([]);
});

test('an attended operation is held in a report’s plan', async () => {
  nodeReporter(database, nodeA).report();
  const result = await planned(nodeACheckout({ '.zshrc': 'a\n' }), 'report', sudoFiles);
  expect(result.run).toEqual([]);
  expect(result.held).toEqual([expect.objectContaining({ reason: { kind: 'attended' } })]);
  expect(nothingLeftToDo(result)).toBe(false);
});

test('an operation whose formula the Agent lacks is held, naming the formula and version', async () => {
  nodeReporter(database, nodeA).report({ formulas: [] });
  const result = await planned(nodeACheckout({ '.zshrc': 'a\n' }));
  expect(result.run).toEqual([]);
  expect(result.held[0]?.reason).toEqual({
    formula: 'files.file',
    kind: 'formula-not-held',
    version: 4,
  });
});

test('an Agent that holds the formula at another version lacks it', async () => {
  nodeReporter(database, nodeA).report({ formulas: [{ name: 'files.file', version: 1 }] });
  const result = await planned(nodeACheckout({ '.zshrc': 'a\n' }));
  expect(result.held[0]?.reason.kind).toBe('formula-not-held');
});

const op = (id: string, requires: string[] = []): RunOperation => ({
  attended: false,
  barrier: false,
  formula: 'files.file',
  formulaVersion: 3,
  id,
  inputs: {},
  requires,
});

test('holdBack holds each dependent, direct or through others, as requires-held', () => {
  const reason: HoldReason = { kind: 'attended' };
  const result = holdBack(
    [op('a'), op('b', ['a']), op('c', ['b']), op('d'), op('e', ['d'])],
    (each) => (each.id === 'a' ? reason : undefined),
  );
  expect(result.run.map((each) => each.id)).toEqual(['d', 'e']);
  expect(result.held).toEqual([
    { id: 'a', reason },
    { id: 'b', reason: { kind: 'requires-held', operation: 'a' } },
    { id: 'c', reason: { kind: 'requires-held', operation: 'b' } },
  ]);
});

test('holdBack finds a dependent that comes before what it requires', () => {
  const result = holdBack([op('b', ['a']), op('a')], (each) =>
    each.id === 'a' ? { kind: 'attended' } : undefined,
  );
  expect(result.run).toEqual([]);
  expect(result.held.map((each) => each.id).toSorted()).toEqual(['a', 'b']);
});

test('holdBack holds a chain listed in reverse order', () => {
  const result = holdBack([op('c', ['b']), op('b', ['a']), op('a'), op('d')], (each) =>
    each.id === 'a' ? { kind: 'attended' } : undefined,
  );
  expect(result.run.map((each) => each.id)).toEqual(['d']);
  expect(result.held).toEqual([
    { id: 'c', reason: { kind: 'requires-held', operation: 'b' } },
    { id: 'b', reason: { kind: 'requires-held', operation: 'a' } },
    { id: 'a', reason: { kind: 'attended' } },
  ]);
});

test('holdBack holds an operation whose held requirement is not its first', () => {
  const result = holdBack([op('a'), op('b'), op('c', ['a', 'b'])], (each) =>
    each.id === 'b' ? { kind: 'attended' } : undefined,
  );
  expect(result.run.map((each) => each.id)).toEqual(['a']);
  expect(result.held).toContainEqual({
    id: 'c',
    reason: { kind: 'requires-held', operation: 'b' },
  });
});

test('an operation already marked attended is attended whatever its formula’s privilege', () => {
  const marked = { ...op('a'), attended: true };
  expect(isAttended(marked, builtInFormulas)).toBe(true);
  expect(isAttended(op('a'), builtInFormulas)).toBe(false);
});

test('a darwin Node plans', async () => {
  nodeReporter(database, nodeA).report({ home: '/Users/user', platform: 'darwin' });
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: darwin\n',
    'layers/base/files/.zshrc': 'a\n',
  });
  const result = await planned(checkout);
  expect(result.run.map(({ operation }) => operation.id)).toEqual(['files.file:~/.zshrc']);
});

test('a provider whose latest capture failed is a plan refusal, naming it', async () => {
  const reporter = nodeReporter(database, nodeA);
  reporter.report();
  reporter.report({
    observed: { files: { provider: 'files', status: 'failed', summary: 'permission denied' } },
  });
  const refused = await refusal(nodeACheckout({ '.zshrc': 'a\n' }));
  expect(refused).toEqual({ kind: 'capture-failed', providers: ['files'] });
  if (refused !== undefined) {
    expect(describePlanRefusal(refused, nodeA)).toContain('once a capture of them succeeds');
  }
});

// The Node holds `.zshrc` as the configuration says, so the stored state is settled.
const settledZshrc = (text: string) => ({
  files: {
    data: { files: [{ exists: true, path: '~/.zshrc', sha256: sha256(text) }] },
    provider: 'files',
    status: 'captured',
    summary: 'one file',
  },
});

const versionLost = (thing: string, withReason = true) => ({
  detail: 'version 1 is no longer held',
  formula: thing.slice(0, thing.indexOf(':')),
  formulaVersion: 1,
  outcome: 'unchecked' as const,
  ...(withReason ? { reason: 'formula-version-lost' as const } : {}),
  since: at(-60_000),
  thing,
});

const lostSnapshot = (things: ReturnType<typeof versionLost>[]) => ({
  checkedAt: at(-1000),
  omitted: 0,
  things,
});

test('a failed capture stored for a provider the Hub no longer has does not refuse the plan', async () => {
  const reporter = nodeReporter(database, nodeA);
  reporter.report({
    observed: {
      'packages.brew': { provider: 'packages.brew', status: 'failed', summary: 'brew failed' },
    },
  });
  reporter.report({ observed: settledZshrc('a\n') });
  const outcome = await plan(nodeACheckout({ '.zshrc': 'a\n' }));
  expect(outcome.kind).toBe('planned');
});

test('plans again an unchecked thing whose formula version is no longer held, though the state is settled', async () => {
  nodeReporter(database, nodeA).report({
    drift: lostSnapshot([versionLost('files.file:~/.zshrc')]),
    observed: settledZshrc('a\n'),
  });
  const result = await planned(nodeACheckout({ '.zshrc': 'a\n' }));
  expect(result.changes).toEqual([
    expect.objectContaining({ action: 'update', item: 'files.file:~/.zshrc', provider: 'files' }),
  ]);
  expect(result.cannotApply).toEqual([]);
  expect(result.run).toHaveLength(1);
  expect(result.run[0]?.operation).toMatchObject({
    formula: 'files.file',
    formulaVersion: builtInFormulas.get('files.file')?.version,
    id: 'files.file:~/.zshrc',
  });
  expect(result.run[0]?.again).toBe('formula-version-lost');
  expect(nothingLeftToDo(result)).toBe(false);
  const lines = describePlan(planView(result));
  expect(lines[0]).toBe('node-a: 1 change(s) to apply.');
  expect(lines.join('\n')).toContain('planned again: its formula version is no longer held');
});

test('a thing whose formula was retired is never planned and never shown as not applied, beside a lost version planned again', async () => {
  nodeReporter(database, nodeA).report({
    drift: {
      ...lostSnapshot([versionLost('files.file:~/.zshrc')]),
      retired: {
        omitted: 300,
        things: [
          {
            formula: 'brew.formula',
            formulaVersion: 3,
            since: at(-60_000),
            thing: 'brew.formula:jq',
          },
        ],
      },
    },
    observed: settledZshrc('a\n'),
  });
  const result = await planned(nodeACheckout({ '.zshrc': 'a\n' }));
  expect(result.run.map(({ operation }) => operation.id)).toEqual(['files.file:~/.zshrc']);
  expect(result.cannotApply).toEqual([]);
  expect(JSON.stringify(result)).not.toContain('brew');
});

test.each(['drifted', 'unrecognized', 'unchecked'] as const)(
  'plans nothing from a %s thing that carries no version-lost reason',
  async (outcome) => {
    nodeReporter(database, nodeA).report({
      drift: lostSnapshot([
        { ...versionLost('files.file:~/.zshrc', false), outcome } as ReturnType<typeof versionLost>,
      ]),
      observed: settledZshrc('a\n'),
    });
    expect(nothingLeftToDo(await planned(nodeACheckout({ '.zshrc': 'a\n' })))).toBe(true);
  },
);

test('does not plan again a thing the configuration no longer declares', async () => {
  nodeReporter(database, nodeA).report({
    drift: lostSnapshot([versionLost('files.file:~/.gone')]),
    observed: settledZshrc('a\n'),
  });
  expect(nothingLeftToDo(await planned(nodeACheckout({ '.zshrc': 'a\n' })))).toBe(true);
});

test('a plan a report starts does not plan again from drift', async () => {
  nodeReporter(database, nodeA).report({
    drift: lostSnapshot([versionLost('files.file:~/.zshrc')]),
    observed: settledZshrc('a\n'),
  });
  expect(nothingLeftToDo(await planned(nodeACheckout({ '.zshrc': 'a\n' }), 'report'))).toBe(true);
});

test('shows that the Agent left out more drift when every thing its snapshot names lost its formula version', async () => {
  nodeReporter(database, nodeA).report({
    drift: { ...lostSnapshot([versionLost('files.file:~/.zshrc')]), omitted: 44 },
    observed: settledZshrc('a\n'),
  });
  const result = await planned(nodeACheckout({ '.zshrc': 'a\n' }));
  expect(result.run.map(({ operation }) => operation.id)).toEqual(['files.file:~/.zshrc']);
  expect(result.cannotApply).toEqual([
    expect.objectContaining({ item: 'drift', provider: 'drift' }),
  ]);
  expect(describePlan(planView(result)).join('\n')).toContain('left out 44 more things');
});

test('says nothing of left-out drift when the snapshot also names drift that is not lost', async () => {
  nodeReporter(database, nodeA).report({
    drift: {
      ...lostSnapshot([
        versionLost('files.file:~/.zshrc'),
        {
          ...versionLost('files.file:~/.other', false),
          outcome: 'drifted',
        } as unknown as ReturnType<typeof versionLost>,
      ]),
      omitted: 44,
    },
    observed: settledZshrc('a\n'),
  });
  expect((await planned(nodeACheckout({ '.zshrc': 'a\n' }))).cannotApply).toEqual([]);
});

test('a thing already planned is planned once, not marked again', async () => {
  nodeReporter(database, nodeA).report({
    drift: lostSnapshot([versionLost('files.file:~/.zshrc')]),
  });
  const result = await planned(nodeACheckout({ '.zshrc': 'a\n' }));
  expect(result.run).toHaveLength(1);
  expect(result.run[0]?.again).toBeUndefined();
});

test('recording a report with such a marker plans and pushes nothing', async () => {
  const reporter = nodeReporter(database, nodeA);
  const { answer } = reporter.report({ drift: lostSnapshot([versionLost('files.file:~/.zshrc')]) });
  expect(answer).toMatchObject({ outcome: 'recorded' });
  expect(database.query('SELECT count(*) AS n FROM run').get()).toEqual({ n: 0 });
});

test('shows a lost thing no operation can be planned again for as not applied, with why', async () => {
  // A copy that is not UTF-8 text is reported and never written, so planning from nothing
  // observed gives it no operation.
  const checkout = writeCheckout({ 'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n' });
  mkdirSync(join(checkout, 'layers/base/files'), { recursive: true });
  writeFileSync(join(checkout, 'layers/base/files/blob'), Buffer.from([255, 254, 0]));
  const id = 'files.file:~/blob';
  nodeReporter(database, nodeA).report({
    drift: lostSnapshot([versionLost(id)]),
    observed: settledZshrc('a\n'),
  });
  const again = await planned(checkout);
  expect(again.run).toEqual([]);
  expect(again.cannotApply.map(({ item }) => item)).toContain(id);
  const lines = describePlan(planView(again)).join('\n');
  expect(lines).toContain('no operation could be planned again');
});

test('one Fleet variable edit changes both readers’ next plans and leaves another Node settled', async () => {
  const nodeB = nodeIdentitySchema.parse('node-b');
  const nodeC = nodeIdentitySchema.parse('node-c');
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ntags: [tool]',
    'fleet/hosts/node-b.yaml': 'name: node-b\nos: debian\ntags: [tool]',
    'fleet/hosts/node-c.yaml': 'name: node-c\nos: debian',
    'layers/base/files/version': '1.0',
    'layers/base/variables.yaml': 'tool: {version: "1.0"}',
    'layers/tag-tool/files.yaml': '"~/version": {template: true}',
    'layers/tag-tool/files/version': `\${tool.version}`,
  });
  const nodes = [nodeA, nodeB, nodeC];
  for (const node of nodes) {
    if (node !== nodeA) {
      pairForTest(database, node, at(0));
    }
    nodeReporter(database, node).report({
      observed: {
        files: {
          data: { files: [{ exists: true, path: '~/version', sha256: sha256('1.0') }] },
          provider: 'files',
          status: 'captured',
          summary: 'one file',
        },
      },
    });
  }
  const plans = () =>
    Promise.all(
      nodes.map(async (node) => {
        const result = await planNode({ checkout, database, now: () => at(5) }, node, 'operator');
        if (result.kind !== 'planned') {
          throw new Error(JSON.stringify(result.refusal));
        }
        return result.plan.run.map((item) => item.operation.inputs);
      }),
    );
  expect(await plans()).toEqual([[], [], []]);
  writeFileSync(join(checkout, 'layers/base/variables.yaml'), 'tool: {version: "2.0"}');
  expect(await plans()).toEqual([
    [expect.objectContaining({ content: '2.0', path: '~/version' })],
    [expect.objectContaining({ content: '2.0', path: '~/version' })],
    [],
  ]);
  for (const node of nodes) {
    expect(runStore(database).list(node)).toEqual([]);
  }
});

function setupRecipe() {
  return writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
    'layers/base/files/.profile': 'export EDITOR=vi\n',
    'layers/base/scripts.yaml': `
setup:
  needsFacts: ['program:tool']
  check: 'test -x ~/bin/tool'
  apply: 'install tool ~/bin/tool'
  outputs: [path]
use:
  inputs:
    BIN: {step: setup, output: path}
  check: 'test -x "$BIN"'
  apply: 'true'
`,
  });
}

const recipeFormulas = [
  { name: 'files.file', version: 4 },
  { name: 'scripts.step', version: 2 },
];

test('a missing inventory fact holds a script and its consumer but still sends the file', async () => {
  nodeReporter(database, nodeA).report({ formulas: recipeFormulas });
  const result = await planned(setupRecipe());
  expect(result.run.map(({ operation }) => operation.formula)).toEqual(['files.file']);
  expect(result.held.map(({ id, reason }) => [id, reason])).toEqual([
    [
      'scripts.step:setup',
      { fact: 'program:tool', kind: 'requires-held', operation: 'inventory:program:tool' },
    ],
    ['scripts.step:use', { kind: 'requires-held', operation: 'scripts.step:setup' }],
  ]);
  expect(describePlan(planView(result)).join('\n')).toContain('program:tool');
});

test('a negative answer permits setup, but an inconclusive refresh invalidates the push even with a prior answer', async () => {
  nodeReporter(database, nodeA).report({ formulas: recipeFormulas });
  const agent = nodeCredentials(database).pairingHashes(nodeA)!.agentCredentialSha256;
  const publish = inventoryRecorder(database, () => at(4));
  const inventory = {
    account: 'user',
    architecture: 'arm64',
    collectedAt: at(1),
    cores: 2,
    cpu: 'arm64',
    disks: [],
    groups: ['staff'],
    issues: [],
    locations: [],
    memoryBytes: 2048,
    platform: 'Linux',
    release: '13',
    software: [],
  };
  const checkout = setupRecipe();
  publish(agent, {
    inventory: { ...inventory, facts: { 'program:tool': { status: 'no' } } },
    sequence: 1,
  });
  const initial = await planned(checkout);
  expect(initial.run.map((entry) => entry.operation.id)).toContain('scripts.step:setup');
  const setup = initial.run.find(({ operation }) => operation.id === 'scripts.step:setup')!;
  expect(setup.operation.formulaVersion).toBe(2);
  expect(setup.operation.inputs).not.toHaveProperty('needsFacts');
  expect(planView(initial).run).not.toContainEqual(
    expect.objectContaining({ needsFacts: expect.anything() }),
  );
  expect(stateMoved({ database }, initial)).toBe(false);
  publish(agent, {
    inventory: {
      ...inventory,
      facts: { 'program:tool': { reason: 'unreadable', status: 'unknown' } },
    },
    sequence: 2,
  });
  expect(stateMoved({ database }, initial)).toBe(true);
  const partial = await planned(checkout, 'report');
  expect(partial.run.map((entry) => entry.operation.formula)).toEqual(['files.file']);
  expect(stateMoved({ database }, partial)).toBe(false);
  publish(agent, {
    inventory: { ...inventory, facts: { 'program:tool': { status: 'yes' } } },
    sequence: 3,
  });
  const known = await planned(checkout);
  expect(known.held).toEqual([]);
  publish(agent, { inventory: null, sequence: 4 });
  expect(stateMoved({ database }, known)).toBe(true);
  expect((await planned(checkout)).run.map((entry) => entry.operation.formula)).toEqual([
    'files.file',
  ]);
});

test('an empty recipe check list leaves the strict script inputs unchanged', async () => {
  nodeReporter(database, nodeA).report({ formulas: recipeFormulas });
  const script = { apply: 'true', check: 'true' };
  const checkout = (step: typeof script & { needsFacts?: string[] }) =>
    writeCheckout({
      'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
      'layers/base/scripts.yaml': JSON.stringify({ setup: step }),
    });
  const original = await planned(checkout(script));
  const empty = await planned(checkout({ ...script, needsFacts: [] }));
  expect(empty.run[0]?.operation).toEqual(original.run[0]?.operation);
  expect(empty.run[0]?.operation.formulaVersion).toBe(2);
});

const absentPair = (folder: string) =>
  writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
    'layers/base/scripts.yaml': `
folder:
  state: absent
${folder}
  outputs: [path]
  check: 'exit 1'
  down: 'true'
record:
  state: absent
  inputs: {FOLDER: {step: folder, output: path}}
  check: 'exit 1'
  down: 'true'
`,
  });

test('an Agent without the read of script outputs holds the read, its consumer and its producer', async () => {
  nodeReporter(database, nodeA).report({ formulas: recipeFormulas });
  const result = await planned(absentPair(''));
  expect(result.run).toEqual([]);
  expect(result.held.map(({ id, reason }) => [id, reason])).toEqual([
    [
      'scripts.outputs:folder',
      { formula: 'scripts.outputs', kind: 'formula-not-held', version: 1 },
    ],
    ['scripts.step:record', { kind: 'requires-held', operation: 'scripts.outputs:folder' }],
    ['scripts.step:folder', { kind: 'requires-held', operation: 'scripts.step:record' }],
  ]);
});

const readFormulas = [...recipeFormulas, { name: 'scripts.outputs', version: 1 }];

test('the read of a producer carries the producer’s inventory facts', async () => {
  nodeReporter(database, nodeA).report({ formulas: readFormulas });
  const result = await planned(absentPair("  needsFacts: ['program:tool']"));
  expect(result.held.map(({ id, reason }) => [id, reason])).toEqual([
    [
      'scripts.outputs:folder',
      { fact: 'program:tool', kind: 'requires-held', operation: 'inventory:program:tool' },
    ],
    ['scripts.step:record', { kind: 'requires-held', operation: 'scripts.outputs:folder' }],
    [
      'scripts.step:folder',
      { fact: 'program:tool', kind: 'requires-held', operation: 'inventory:program:tool' },
    ],
  ]);
});

test('the read of an elevated producer needs sudo as the producer does', async () => {
  nodeReporter(database, nodeA).report({ formulas: readFormulas });
  const checkout = absentPair('  elevation: sudo');
  const ordinary = await planned(checkout);
  expect(ordinary.run).toEqual([]);
  expect(ordinary.held[0]).toMatchObject({
    elevation: 'sudo',
    id: 'scripts.outputs:folder',
    needsSudo: 'declared',
    reason: { kind: 'attended' },
  });
  const result = await planNode({ checkout, database, now: () => at(0) }, nodeA, 'operator', {
    sudo: true,
  });
  if (result.kind !== 'planned') {
    throw new Error('no plan');
  }
  expect(
    result.plan.run.map(({ operation, needsSudo }) => [
      operation.id,
      operation.attended,
      needsSudo,
    ]),
  ).toEqual([
    ['scripts.outputs:folder', true, 'declared'],
    ['scripts.step:record', false, undefined],
    ['scripts.step:folder', true, 'declared'],
  ]);
});

test('an operator can release sudo holds and their dependents without releasing inventory holds', async () => {
  nodeReporter(database, nodeA).report({ formulas: recipeFormulas });
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
    'layers/base/scripts.yaml': `
setup:
  elevation: root
  checkAs: user
  check: 'true'
  apply: 'true'
  outputs: [LOCATION]
use:
  inputs: {TARGET: {step: setup, output: LOCATION}}
  check: 'true'
  apply: 'true'
wait:
  elevation: sudo
  needsFacts: ['program:tool']
  check: 'true'
  apply: 'true'
`,
  });
  const ordinary = await planned(checkout);
  expect(ordinary.run).toEqual([]);
  expect(ordinary.held[0]).toMatchObject({ needsSudo: 'declared', reason: { kind: 'attended' } });
  expect(ordinary.held[1]?.reason.kind).toBe('requires-held');
  const result = await planNode({ checkout, database, now: () => at(0) }, nodeA, 'operator', {
    sudo: true,
  });
  if (result.kind !== 'planned') {
    throw new Error('no plan');
  }
  expect(result.plan.run.map(({ operation }) => operation.attended)).toEqual([true, false]);
  expect(result.plan.run[0]?.description).toContain('root, check as user');
  expect(result.plan.held[0]?.reason).toMatchObject({ fact: 'program:tool' });
  expect(result.plan.sudo).toBe(true);
});

test('replayed discovery holds only that subject until an authorized completion', async () => {
  const reporter = nodeReporter(database, nodeA);
  reporter.report({ formulas: recipeFormulas });
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
    'layers/base/scripts.yaml':
      "one: {check: 'true', apply: 'true'}\ntwo: {check: 'true', apply: 'true'}",
  });
  const first = (await planned(checkout)).run[0]!.operation;
  const record = (status: 'failed' | 'completed', authorized: boolean) => {
    const run = newRunIdentity();
    runStore(database).recordPending(nodeA, run, reporter.log, [first], at(1), authorized);
    reporter.report({
      extra: [
        { kind: 'run', payload: { event: 'accepted', operations: [first.id], run } },
        { kind: 'operation', payload: { operation: first.id, run, status: 'working' } },
        {
          kind: 'operation',
          payload: {
            detail: 'example',
            operation: first.id,
            run,
            status,
            ...(status === 'failed' ? { reason: 'needs-sudo' } : {}),
          },
        },
        { kind: 'run', payload: { event: 'ended', run } },
      ],
      formulas: recipeFormulas,
    });
    return runStore(database).get(run);
  };
  expect(record('failed', false)?.operations[0]).toMatchObject({ reason: 'needs-sudo' });
  expect((await planned(checkout, 'report')).run.map((x) => x.operation.id)).toEqual([
    'scripts.step:two',
  ]);
  record('completed', false);
  expect((await planned(checkout)).held[0]).toMatchObject({
    id: first.id,
    needsSudo: 'discovered',
  });
  const approved = await planNode({ checkout, database, now: () => at(3) }, nodeA, 'operator', {
    sudo: true,
  });
  expect(approved).toMatchObject({
    plan: { run: [{ operation: { attended: true } }, { operation: { attended: false } }] },
  });
  record('completed', true);
  expect((await planned(checkout)).held).toEqual([]);
});

const sync = {
  args: [],
  availability: 'session' as const,
  catchUp: false,
  command: '/bin/sync',
  log: '~/.local/state/sync.log',
  schedule: { everyMinutes: 15 },
};
const syncObservation = (system: boolean, session: boolean) => ({
  jobs: {
    data: {
      rows: [
        {
          digest: jobDigest(sync),
          installation: 'first',
          installedAt: at(0),
          name: 'sync',
          registered: true,
          schedule: sync.schedule,
          system,
        },
      ],
      session,
      zone: 'UTC',
    },
    provider: 'jobs',
    status: 'captured',
    summary: 'one job',
  },
});
const jobFormulas = [{ name: 'jobs.schedule', version: 1 }];

test('replanning a lost job formula still checks the scheduler session', async () => {
  const reporter = nodeReporter(database, nodeA);
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
    'layers/base/jobs.yaml': JSON.stringify({ sync }),
  });
  const report = (session: boolean) =>
    reporter.report({
      drift: lostSnapshot([versionLost('jobs.schedule:sync')]),
      formulas: jobFormulas,
      observed: syncObservation(false, session),
    });
  report(false);
  const held = await planned(checkout);
  expect(held.run).toEqual([]);
  expect(describePlan(planView(held)).join('\n')).toContain('session');
  report(true);
  const ready = await planned(checkout);
  expect(ready.run).toMatchObject([
    {
      again: 'formula-version-lost',
      operation: { attended: true, id: 'jobs.schedule:sync' },
    },
  ]);
});

test('a system schedule removal requires one-run sudo alone and warns until verified', async () => {
  nodeReporter(database, nodeA).report({
    formulas: jobFormulas,
    observed: syncObservation(true, false),
  });
  const checkout = nodeACheckout();
  const ordinary = await planned(checkout);
  expect(ordinary.held).toMatchObject([{ id: 'jobs.schedule:sync', needsSudo: 'declared' }]);
  expect(describePlan(planView(ordinary)).join('\n')).toContain('may still run');
  const request = { sudo: true };
  const context = { checkout, database, now: () => at(5) };
  expect(await planNode(context, nodeA, 'operator', request)).toMatchObject({
    plan: { run: [{ operation: { attended: true, inputs: { job: null, system: true } } }] },
  });
  expect(await planNode(context, nodeA, 'report', request)).toMatchObject({
    plan: { run: [], sudo: false },
  });
});

// Publishes what the Agent of node-a last answered about its sudo rules, as each inspection does.
function sudoRules() {
  const agent = nodeCredentials(database).pairingHashes(nodeA)!.agentCredentialSha256;
  const publish = inventoryRecorder(database, () => at(4));
  let sequence = 0;
  return (rules: object | null) => {
    sequence += 1;
    publish(agent, {
      inventory: rules && {
        account: 'user',
        architecture: 'arm64',
        collectedAt: at(1),
        cores: 2,
        cpu: 'arm64',
        disks: [],
        facts: {},
        groups: [],
        issues: [],
        locations: [],
        memoryBytes: 2048,
        platform: 'Linux',
        release: '13',
        software: [],
        ...rules,
      },
      sequence,
    });
  };
}
const ids = (entries: readonly { id: string }[]) => entries.map(({ id }) => id);
const sent = (result: NodePlan) => ids(result.run.map(({ operation }) => operation));

test.each(['operator', 'report'] as const)(
  'full passwordless sudo sends elevated steps as routine work for a plan started by the %s',
  async (startedBy) => {
    nodeReporter(database, nodeA).report({ formulas: recipeFormulas });
    const rules = sudoRules();
    const checkout = writeCheckout({
      'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
      'layers/base/scripts.yaml': `
whole: {elevation: root, check: 'true', apply: 'true'}
partly: {elevation: sudo, check: 'true', apply: 'true'}
`,
    });
    const both = ['scripts.step:partly', 'scripts.step:whole'];
    for (const answer of [
      {},
      { fullPasswordlessSudo: 'password-required' },
      { fullPasswordlessSudo: 'denied' },
      { fullPasswordlessSudo: 'unknown' },
    ]) {
      rules(answer);
      // oxlint-disable-next-line eslint/no-await-in-loop -- each answer replaces the last.
      const held = await planned(checkout, startedBy);
      expect(ids(held.held).toSorted()).toEqual(both);
      expect(held.run).toEqual([]);
    }
    rules({ fullPasswordlessSudo: 'allowed' });
    const ready = await planned(checkout, startedBy);
    expect(sent(ready).toSorted()).toEqual(both);
    expect(ready.held).toEqual([]);
    expect(ready.run.map(({ operation }) => operation.attended)).toEqual([false, false]);
    expect(planView(ready).next).toBeUndefined();
    expect(describePlan(planView(ready)).join('\n')).toContain('full passwordless sudo');
    // An answer that changed, or an inspection that failed, before the push stops it.
    expect(stateMoved({ database }, ready)).toBe(false);
    rules({ fullPasswordlessSudo: 'password-required' });
    expect(stateMoved({ database }, ready)).toBe(true);
    rules({ fullPasswordlessSudo: 'allowed' });
    rules(null);
    expect(stateMoved({ database }, ready)).toBe(true);
    expect((await planned(checkout, startedBy)).run).toEqual([]);
  },
);

test('full passwordless sudo leaves a system schedule and a network change to an operator', async () => {
  nodeReporter(database, nodeA).report({
    formulas: [...jobFormulas, ...recipeFormulas],
    observed: syncObservation(true, false),
  });
  sudoRules()({ fullPasswordlessSudo: 'allowed' });
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
    'layers/base/scripts.yaml':
      "route: {elevation: root, changesNetwork: true, check: 'true', apply: 'true'}\n",
  });
  // Removing the installed schedule needs root, though nothing declares it any more.
  expect(hasOpenRootWork(database, nodeA)).toBe(true);
  const ordinary = await planned(checkout);
  expect(ordinary.held).toEqual([]);
  expect(ordinary.run).toMatchObject([
    { operation: { attended: true, barrier: true, id: 'scripts.step:route', network: 'agent' } },
    { operation: { attended: true, id: 'jobs.schedule:sync' } },
  ]);
  const report = await planned(checkout, 'report');
  expect(report.run).toEqual([]);
  expect(ids(report.held)).toEqual(['scripts.step:route', 'jobs.schedule:sync']);
});

test('full passwordless sudo still asks approval for a job of another account', async () => {
  nodeReporter(database, nodeA).report({
    formulas: jobFormulas,
    observed: {
      jobs: {
        data: { accounts: ['root'], rows: [], session: false, zone: 'UTC' },
        provider: 'jobs',
        status: 'captured',
        summary: 'no jobs',
      },
    },
  });
  sudoRules()({ fullPasswordlessSudo: 'allowed' });
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
    'layers/base/jobs.yaml': JSON.stringify({
      sync: { ...sync, account: 'root', availability: 'unattended', log: '/var/log/sync.log' },
    }),
  });
  expect((await planned(checkout)).held).toMatchObject([
    { id: 'jobs.schedule:sync', reason: { jobApproval: true } },
  ]);
  const approved = await planNode({ checkout, database, now: () => at(5) }, nodeA, 'operator', {
    approveJobs: true,
  });
  expect(approved).toMatchObject({
    plan: { held: [], run: [{ operation: { attended: true, id: 'jobs.schedule:sync' } }] },
  });
});

test('allowed commands release only an elevation: sudo step that lists them, and nothing else does', async () => {
  nodeReporter(database, nodeA).report({ formulas: recipeFormulas });
  const rules = sudoRules();
  const call = { args: ['reload'], command: '/usr/bin/example' };
  const step = { apply: 'true', check: 'true', passwordlessSudo: [call] };
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
    'layers/base/scripts.yaml': JSON.stringify({
      listed: { ...step, elevation: 'sudo' },
      unlisted: { apply: 'true', check: 'true', elevation: 'sudo' },
      whole: { ...step, elevation: 'root' },
    }),
  });
  const key = sha256(JSON.stringify(['/usr/bin/example', 'reload']));
  rules({ fullPasswordlessSudo: 'denied', passwordlessSudo: { [key]: 'allowed' } });
  for (const startedBy of ['operator', 'report'] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one database.
    const result = await planned(checkout, startedBy);
    expect(sent(result)).toEqual(['scripts.step:listed']);
    expect(result.run[0]?.operation.attended).toBe(false);
  }
  rules({ fullPasswordlessSudo: 'denied', passwordlessSudo: { [key]: 'password-required' } });
  const authorized = await planNode({ checkout, database, now: () => at(5) }, nodeA, 'operator', {
    sudo: true,
  });
  expect(authorized).toMatchObject({
    plan: {
      held: [{ id: 'scripts.step:listed' }, { id: 'scripts.step:whole' }],
      run: [{ operation: { id: 'scripts.step:unlisted' } }],
    },
  });
});

test('a need found by an earlier run waits for an operator’s apply, then clears', async () => {
  const reporter = nodeReporter(database, nodeA);
  reporter.report({ formulas: recipeFormulas });
  const rules = sudoRules();
  rules({ fullPasswordlessSudo: 'allowed' });
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
    'layers/base/scripts.yaml': "one: {elevation: root, check: 'true', apply: 'true'}",
  });
  const [first] = (await planned(checkout)).run;
  const record = (status: 'failed' | 'completed', authorized: boolean) => {
    const run = newRunIdentity();
    const { id } = first!.operation;
    runStore(database).recordPending(
      nodeA,
      run,
      reporter.log,
      [first!.operation],
      at(1),
      authorized,
    );
    reporter.report({
      extra: [
        { kind: 'run', payload: { event: 'accepted', operations: [id], run } },
        { kind: 'operation', payload: { operation: id, run, status: 'working' } },
        {
          kind: 'operation',
          payload: {
            detail: 'example',
            operation: id,
            run,
            status,
            ...(status === 'failed' ? { reason: 'needs-sudo' } : {}),
          },
        },
        { kind: 'run', payload: { event: 'ended', run } },
      ],
      formulas: recipeFormulas,
    });
  };
  expect(hasOpenRootWork(database, nodeA)).toBe(false);
  record('failed', true);
  expect(hasOpenRootWork(database, nodeA)).toBe(true);
  expect((await planned(checkout, 'report')).run).toEqual([]);
  expect(sent(await planned(checkout))).toEqual(['scripts.step:one']);
  record('completed', true);
  expect(hasOpenRootWork(database, nodeA)).toBe(false);
  expect(sent(await planned(checkout, 'report'))).toEqual(['scripts.step:one']);
});

test('standing permission checks use current evidence for the exact arguments and survive one-run approval', async () => {
  nodeReporter(database, nodeA).report({ formulas: recipeFormulas });
  const agent = nodeCredentials(database).pairingHashes(nodeA)!.agentCredentialSha256;
  const publish = inventoryRecorder(database, () => at(4));
  const call = { args: ['reload', 'private argument'], command: '/usr/bin/example' };
  const alternative = { ...call, args: ['reload private', 'argument'] };
  const checkout = (command = call) =>
    writeCheckout({
      'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
      'layers/base/files/.profile': 'true',
      'layers/base/scripts.yaml': JSON.stringify({
        setup: { apply: 'true', check: 'true', outputs: ['path'], passwordlessSudo: [command] },
        use: { apply: 'true', check: 'true', inputs: { BIN: { output: 'path', step: 'setup' } } },
      }),
    });
  const dir = checkout();
  const missing = await planned(dir);
  expect(missing.held[0]?.reason).toMatchObject({ sudoPermission: 'missing' });
  const key = sha256(JSON.stringify(['/usr/bin/example', 'reload', 'private argument']));
  const alternate = sha256(JSON.stringify(['/usr/bin/example', 'reload private', 'argument']));
  const inventory = {
    account: 'user',
    architecture: 'arm64',
    collectedAt: at(1),
    cores: 2,
    cpu: 'arm64',
    disks: [],
    facts: {},
    groups: ['staff'],
    issues: [],
    locations: [],
    memoryBytes: 2048,
    platform: 'Linux',
    release: '13',
    software: [],
  };
  publish(agent, {
    inventory: { ...inventory, passwordlessSudo: { [key]: 'allowed' } },
    sequence: 1,
  });
  const ready = await planned(dir);
  expect(ready.held).toEqual([]);
  expect(ready.run[1]?.operation).toMatchObject({
    attended: false,
    inputs: { passwordlessSudo: [call] },
  });
  expect(stateMoved({ database }, ready)).toBe(false);
  expect(JSON.stringify(planView(ready))).not.toContain('private');
  expect(describePlan(planView(ready)).join('\n')).toContain('verify 1 passwordless sudo command');
  expect((await planned(checkout(alternative))).held[0]?.reason).toMatchObject({
    sudoPermission: 'missing',
  });
  publish(agent, {
    inventory: { ...inventory, passwordlessSudo: { [alternate]: 'allowed', [key]: 'allowed' } },
    sequence: 2,
  });
  expect(planDigest(await planned(checkout(alternative)))).not.toBe(planDigest(ready));
  publish(agent, {
    inventory: { ...inventory, passwordlessSudo: { [key]: 'denied' } },
    sequence: 3,
  });
  expect(stateMoved({ database }, ready)).toBe(true);
  const denied = await planNode({ checkout: dir, database, now: () => at(5) }, nodeA, 'operator', {
    sudo: true,
  });
  if (denied.kind !== 'planned') {
    throw new Error('no plan');
  }
  expect(denied.plan.run.map(({ operation }) => operation.formula)).toEqual(['files.file']);
  expect(denied.plan.held[0]?.reason).toMatchObject({ sudoPermission: 'denied' });
  expect(denied.plan.held[1]?.reason).toEqual({
    kind: 'requires-held',
    operation: 'scripts.step:setup',
  });
  const shown = describePlan(planView(denied.plan)).join('\n');
  expect(shown).toMatch(/setup.*passwordless sudo.*#1.*denied.*Check.*policy/u);
  expect(shown).not.toContain('private');
  publish(agent, {
    inventory: { ...inventory, passwordlessSudo: { [key]: 'unknown' } },
    sequence: 4,
  });
  const unknown = await planned(dir, 'report');
  expect(unknown.held[0]?.reason).toMatchObject({ sudoPermission: 'unknown' });
  expect(describePlan(planView(unknown)).join('\n')).toContain('could not verify');
  publish(agent, { inventory: null, sequence: 5 });
  expect((await planned(dir)).held[0]?.reason).toMatchObject({ sudoPermission: 'missing' });
});

test.each([
  { count: 9, width: 1 },
  { count: 1, width: 8300 },
])(
  'explain a Node-wide sudo check limit while sending independent work ($count × $width)',
  async ({ count, width }) => {
    nodeReporter(database, nodeA).report({ formulas: recipeFormulas });
    const step = (label: string) => ({
      apply: 'true',
      check: 'exit 1',
      passwordlessSudo: Array.from({ length: count }, (_, index) => ({
        args: [label.repeat(width), String(index)],
        command: '/usr/local/bin/example',
      })),
    });
    const dir = writeCheckout({
      'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
      'layers/base/files/.profile': 'true',
      'layers/base/scripts.yaml': JSON.stringify({ first: step('a'), second: step('b') }),
    });
    const outcome = await planned(dir);
    expect(outcome.run.map((row) => row.operation.formula)).toEqual(['files.file']);
    expect(outcome.held).toHaveLength(2);
    const message = describePlan(planView(outcome)).join('\n');
    expect(message).toMatch(/16 distinct commands.*16 KiB/u);
    expect(message).not.toContain('refresh inventory');
  },
);

test('only marked steps are network barriers and approval covers the fresh checks', async () => {
  nodeReporter(database, nodeA).report({ formulas: recipeFormulas });
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
    'layers/base/scripts.yaml': `
route: {changesNetwork: true, check: 'false', apply: 'true'}
ordinary: {check: 'false', apply: 'true'}
`,
  });
  const result = await planned(checkout);
  expect(result.run.map(({ operation }) => operation)).toMatchObject([
    { attended: true, barrier: true, network: 'agent' },
    { attended: false, barrier: false },
  ]);
  expect(describePlan(planView(result)).join('\n')).toContain('fresh Agent connection');
  expect(describePlan(planView(result)).join('\n')).not.toContain('SSH');
  expect((await planned(checkout, 'report')).run.map(({ operation }) => operation.id)).toEqual([
    'scripts.step:ordinary',
  ]);
  sshRoutes(database).record(
    nodeA,
    { account: 'user', address: 'node-a.example.com', port: 22 },
    at(6),
  );
  const incomplete = await planned(checkout);
  expect(incomplete.run.map(({ operation }) => operation.id)).toEqual(['scripts.step:ordinary']);
  expect(incomplete.held).toMatchObject([
    { id: 'scripts.step:route', network: 'adoption', reason: { kind: 'requires-held' } },
  ]);
  expect(describePlan(planView(incomplete)).join('\n')).toContain('adopt it again to record it');
  sshRoutes(database).recordManagedAccount(nodeA, 'user');
  const adopted = await planned(checkout);
  expect(adopted.run[0]?.operation.network).toBe('adoption');
  expect(describePlan(planView(adopted)).join('\n')).toContain('fresh SSH login');
  expect(planDigest(adopted)).not.toBe(planDigest(result));
  expect(stateMoved({ database }, result)).toBe(true);
});

test('the planner adds checks for an adapter that reports a known network effect', async () => {
  nodeReporter(database, nodeA).report();
  const formulas = new Map(builtInFormulas);
  const file = formulas.get('files.file')!;
  // A representative adapter with direct knowledge of a specific operation.
  formulas.set(file.name, {
    ...file,
    changesNetwork: (inputs) => file.subject(inputs) === '~/route',
  });
  const result = await planned(nodeACheckout({ ordinary: 'b', route: 'a' }), 'operator', formulas);
  expect(result.run.map(({ operation }) => operation)).toMatchObject([
    { attended: false, barrier: false, id: 'files.file:~/ordinary' },
    { attended: true, barrier: true, id: 'files.file:~/route', network: 'agent' },
  ]);
});
