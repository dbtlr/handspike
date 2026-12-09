import type { Database } from 'bun:sqlite';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describePlan, describePlanRefusal } from '@handspike/api/describe.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { JsonValue } from '@handspike/api/json.js';
import type { RunOperation } from '@handspike/api/run.js';
import { sha256 } from '@handspike/engine/capture/files.js';
import type { Formula } from '@handspike/engine/formula/formula.js';
import { builtInFormulas } from '@handspike/engine/formulas/index.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { nodeCredentials } from '../database/credentials.js';
import { openDatabase } from '../database/open.js';
import { at, nodeACheckout, nodeReporter, writeCheckout } from './fixture.js';
import type { NodeReport } from './fixture.js';
import {
  holdBack,
  hubPlannedProviders,
  isAttended,
  nothingLeftToDo,
  planNode,
  planView,
} from './plan.js';
import type { HoldReason, NodePlan, PlanOutcome } from './plan.js';

const nodeA = nodeIdentitySchema.parse('node-a');
let database: Database;

beforeEach(() => {
  database = openDatabase(join(makeScratchDirectory('hub-plan'), 'hub.db'));
  nodeCredentials(database).pair(nodeA, at(0));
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

test('the Hub plans without the handspike planner, so cli/dist/handspike gives no operation', async () => {
  nodeReporter(database, nodeA).report();
  const checkout = nodeACheckout();
  mkdirSync(join(checkout, 'cli/dist'), { recursive: true });
  writeFileSync(join(checkout, 'cli/dist/handspike'), 'binary');
  expect(hubPlannedProviders).not.toContain('handspike');
  const result = await planned(checkout);
  expect(result.run.map((each) => each.operation.formula)).not.toContain('handspike.binary');
  expect(result.changes.map((each) => each.provider)).not.toContain('handspike');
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
    version: 2,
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
  formulaVersion: 2,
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

/** The formulas an Agent reports, each at the version the engine has. */
const heldAt = (...names: string[]) =>
  names.map((name) => ({ name, version: builtInFormulas.get(name)?.version ?? 0 }));

/**
 * Plans for the Node with `missing` observed, then reports `settled` with every operation of that
 * plan marked unchecked because its formula version is no longer held, and plans again. Gives the
 * ids of the first run and the second plan.
 */
async function plannedAfterVersionLost(
  checkout: string,
  shape: Pick<NodeReport, 'formulas' | 'home' | 'platform'>,
  missing: Readonly<Record<string, JsonValue>>,
  settled: (first: NodePlan) => Readonly<Record<string, JsonValue>>,
): Promise<{ ids: string[]; again: NodePlan }> {
  const reporter = nodeReporter(database, nodeA);
  reporter.report({ ...shape, observed: missing });
  const first = await planned(checkout);
  const ids = first.run.map(({ operation }) => operation.id);
  reporter.report({
    ...shape,
    drift: lostSnapshot(ids.map((id) => versionLost(id))),
    observed: settled(first),
  });
  return { again: await planned(checkout), ids };
}

const markedAgain = (result: NodePlan) =>
  result.run.flatMap(({ again, operation }) => (again === undefined ? [] : [operation.id]));

const darwinCheckout = (packages: string) =>
  writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: darwin\n',
    'layers/base/packages.yaml': packages,
  });

const brewObserved = (data: JsonValue) => ({
  'packages.brew': { data, provider: 'packages.brew', status: 'captured', summary: 'brew' },
});

test.each([
  {
    captured: {
      casks: [],
      formulae: [{ aliases: [], name: 'jq', oldnames: [], tap: 'homebrew/core' }],
      taps: [],
    },
    formula: 'brew.formula',
    id: 'brew.formula:jq',
    packages: 'brew:\n  formulae: [jq]\n',
  },
  {
    captured: {
      casks: [],
      formulae: [],
      taps: [{ name: 'user/tools', remote: 'https://example.com/user/homebrew-tools' }],
    },
    formula: 'brew.tap',
    id: 'brew.tap:user/tools',
    packages: 'brew:\n  taps: [{ name: user/tools }]\n',
  },
  {
    captured: { casks: [{ name: 'font-example', tap: 'homebrew/cask' }], formulae: [], taps: [] },
    formula: 'brew.cask',
    id: 'brew.cask:font-example',
    packages: 'brew:\n  casks: [font-example]\n',
  },
])('plans again $id, which Homebrew holds', async ({ captured, formula, id, packages }) => {
  const { again, ids } = await plannedAfterVersionLost(
    darwinCheckout(packages),
    { formulas: heldAt(formula), home: '/Users/user', platform: 'darwin' },
    brewObserved({ casks: [], formulae: [], taps: [] }),
    () => brewObserved(captured),
  );
  expect(ids).toEqual([id]);
  expect(markedAgain(again)).toEqual([id]);
});

test('plans again the install of mise and the tools and config it holds', async () => {
  const { again, ids } = await plannedAfterVersionLost(
    writeCheckout({
      'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
      'layers/base/mise.yaml': 'tools:\n  node: latest\n',
    }),
    { formulas: heldAt('installer.tool', 'mise.tool', 'files.file') },
    {},
    (first) => {
      const config = first.run.find(({ operation }) => operation.formula === 'files.file');
      const { content } = (config?.operation.inputs ?? {}) as { content?: unknown };
      return {
        mise: {
          data: {
            config: {
              exists: true,
              path: '~/.config/mise/config.toml',
              sha256: sha256(String(content)),
            },
            tools: { node: [{ installed: true, requested: 'latest', version: '24.0.0' }] },
          },
          provider: 'mise',
          status: 'captured',
          summary: 'mise',
        },
      };
    },
  );
  expect(ids).toContain('installer.tool:mise');
  expect(markedAgain(again).toSorted()).toEqual(ids.toSorted());
});

// A workspace with no remote: trusted with its tools installed, or untrusted and missing one.
const workspace = (trusted: boolean) => ({
  workspaces: {
    data: {
      root: '~/workspaces',
      workspaces: [
        {
          git: { branch: 'main', remote: null },
          mise: { missing: trusted ? [] : ['node'], trusted },
          name: 'notes',
        },
      ],
    },
    provider: 'workspaces',
    status: 'captured',
    summary: 'one workspace',
  },
});

test('shows a lost thing no operation can be planned again for as not applied, with why', async () => {
  const { again, ids } = await plannedAfterVersionLost(
    writeCheckout({
      'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
      'layers/base/workspaces.yaml': 'repos:\n  - name: notes\n',
    }),
    { formulas: heldAt('mise.trust', 'mise.dir-tools') },
    {
      ...workspace(false),
      mise: {
        data: { config: { exists: false }, tools: {} },
        provider: 'mise',
        status: 'captured',
        summary: 'mise',
      },
    },
    () => workspace(true),
  );
  expect(ids).toEqual(['mise.trust:~/workspaces/notes', 'mise.dir-tools:~/workspaces/notes']);
  expect(again.run).toEqual([]);
  expect(again.cannotApply.map(({ item }) => item).toSorted()).toEqual(ids.toSorted());
  const lines = describePlan(planView(again)).join('\n');
  expect(lines).toContain('no operation could be planned again');
});
