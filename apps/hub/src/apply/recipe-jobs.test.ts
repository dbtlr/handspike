import { join } from 'node:path';

import { describePlan } from '@handspike/api/describe.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { JsonValue } from '@handspike/api/json.js';
import { planViewSchema } from '@handspike/api/requests.js';
import { sha256 } from '@handspike/engine/capture/files.js';
import { hostSchema } from '@handspike/engine/fleet/schema.js';
import { jobDigest } from '@handspike/engine/jobs/schema.js';
import { compose } from '@handspike/engine/layers/compose.js';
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

// A job a recipe places reaches the plan as an ordinary scheduled job. It waits for the executable
// and the package its references require, says which use placed it, and needs the approval any
// system job needs.

const node = nodeIdentitySchema.parse('node-a');
const script = '#!/bin/sh\necho report\n';

const recipes = `recipes:
  report-tool:
    inputs: [home]
    packages:
      node: {manager: mise, name: node, version: "22"}
    files:
      "~/bin/report": {content: "#!/bin/sh\\necho report\\n", mode: "0755"}
    expose:
      command: {value: "\${home}/bin/report", requires: ["~/bin/report", node]}
  nightly-report:
    inputs: [command]
    jobs:
      report:
        command: "\${command}"
        args: ["--nightly"]
        log: "~/logs/report.log"
        schedule: {at: ["02:30"]}
  system-report:
    inputs: [command]
    jobs:
      report:
        command: "\${command}"
        log: /var/log/report.log
        schedule: {at: ["02:30"]}
        availability: unattended
        account: svc
  unattended-report:
    inputs: [command]
    jobs:
      report:
        command: "\${command}"
        log: "~/logs/report.log"
        schedule: {at: ["02:30"]}
        availability: unattended
  literal-job:
    jobs:
      cleanup: {command: /usr/bin/true, log: "~/logs/cleanup.log", schedule: {everyMinutes: 30}}
  reporting:
    inputs: [home]
    use:
      tool: {recipe: report-tool, with: {home: "\${home}"}}
      nightly: {recipe: nightly-report, with: {command: {ref: tool.command}}}
`;

const forms = {
  added: `use:
  tool:
    recipe: report-tool
    with: {home: /home/user}
    compose:
      nightly: {recipe: nightly-report, with: {command: {ref: command}}}
`,
  nested: 'use:\n  reports: {recipe: reporting, with: {home: /home/user}}\n',
};

const formulas = [
  { name: 'files.file', version: 4 },
  { name: 'files.link', version: 2 },
  { name: 'settings.key', version: 3 },
  { name: 'packages.item', version: 2 },
  { name: 'scripts.step', version: 2 },
  { name: 'scripts.outputs', version: 1 },
  { name: 'jobs.schedule', version: 1 },
];
const nodeOp = 'packages.item:mise:node';
const fileOp = 'files.file:~/bin/report';
const jobOp = 'jobs.schedule:report';
const node22 = { manager: 'mise', name: 'node', state: 'present', version: '22' };

const miseReading = (installed: boolean, present = true): JsonValue => ({
  checks: installed ? [{ installedByHandspike: true, item: node22, versions: ['22.4.1'] }] : [],
  installed: present,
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
});

// A value built from typed objects, as the JSON a report carries.
// oxlint-disable-next-line unicorn/prefer-structured-clone -- the round trip is the point: it drops what JSON cannot carry
const plainJson = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value));

const captured = (provider: string, data: unknown): [string, JsonValue] => [
  provider,
  { data: plainJson(data), provider, status: 'captured', summary: '' },
];

type Settled = {
  /** False when mise itself is missing, so the package waits for its setup and for an inventory. */
  mise?: boolean;
  node?: boolean;
  file?: boolean;
  jobs?: { name: string; job: Parameters<typeof jobDigest>[0] }[];
};

/** What the Node reports: the package, the executable and the scheduler, each settled or not. */
function reading(settled: Settled = {}) {
  return Object.fromEntries([
    captured('packages', {
      checks: [],
      installed: false,
      markers: [],
      mise: miseReading(settled.node ?? false, settled.mise ?? true),
      otherOwner: false,
      rows: [],
      selection: sha256(stableJson({ inventory: true, items: [] })),
      writable: false,
    }),
    captured('files', {
      files: settled.file
        ? [{ exists: true, mode: 0o755, path: '~/bin/report', sha256: sha256(script) }]
        : [],
    }),
    captured('keys', { keys: [] }),
    captured('jobs', {
      accounts: ['svc'],
      rows: (settled.jobs ?? []).map(({ name, job }) => ({
        digest: jobDigest(job),
        installation: 'first',
        installedAt: at(0),
        name,
        registered: true,
        schedule: job.schedule,
        system: job.availability === 'unattended',
      })),
      session: true,
      zone: 'UTC',
    }),
  ]);
}

function fleetNode(uses: string, extra: Record<string, string> = {}) {
  const database = openDatabase(join(makeScratchDirectory('recipe-jobs-'), 'hub.db'));
  onTestFinished(() => database.close());
  pairForTest(database, node, at(0));
  const agent = nodeCredentials(database).pairingHashes(node)!.agentCredentialSha256;
  const reporter = nodeReporter(database, node);
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
    'layers/base/recipes.yaml': `${recipes}${uses}`,
    ...extra,
  });
  const inspect = () =>
    inventoryRecorder(database, () => at(4))(agent, {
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
        software: [],
      },
      sequence: 1,
    });
  const outcome = (request: { sudo?: boolean; approveJobs?: boolean } = {}) =>
    planNode({ checkout, database, now: () => at(5) }, node, 'operator', request);
  const plan = async (request: { sudo?: boolean; approveJobs?: boolean } = {}) => {
    const result = await outcome(request);
    if (result.kind !== 'planned') {
      throw new Error(JSON.stringify(result));
    }
    return result.plan;
  };
  const composed = () => compose(checkout, hostSchema.parse({ name: 'node-a', os: 'debian' }));
  return { composed, inspect, outcome, plan, reporter };
}

const requires = (run: readonly { operation: { id: string; requires: readonly string[] } }[]) =>
  Object.fromEntries(run.map(({ operation }) => [operation.id, operation.requires]));

for (const form of ['nested', 'added'] as const) {
  test(`${form}: a missing package and executable run, then the job, in one run`, async () => {
    const { inspect, plan, reporter } = fleetNode(forms[form]);
    inspect();
    reporter.report({ formulas, observed: reading() });
    const result = await plan();
    expect(result.held).toEqual([]);
    expect(requires(result.run)).toEqual(
      Object.fromEntries([
        [fileOp, []],
        [nodeOp, []],
        [jobOp, [fileOp, nodeOp]],
      ]),
    );
  });

  test(`${form}: with both settled, only the job is planned, and a repeat plans nothing`, async () => {
    const { composed, inspect, plan, reporter } = fleetNode(forms[form]);
    inspect();
    reporter.report({ formulas, observed: reading({ file: true, node: true }) });
    expect(requires((await plan()).run)).toEqual({ [jobOp]: [] });
    const job = (await composed()).jobs!.get('report')!;
    reporter.report({
      formulas,
      observed: reading({ file: true, jobs: [{ job, name: 'report' }], node: true }),
    });
    const repeat = await plan();
    expect(repeat.run).toEqual([]);
    expect(repeat.held).toEqual([]);
    expect(repeat.changes).toEqual([]);
  });
}

test('a job a recipe names is not planned for removal, and an unnamed installed job is', async () => {
  const { composed, inspect, plan, reporter } = fleetNode(forms.added);
  inspect();
  const job = (await composed()).jobs!.get('report')!;
  reporter.report({
    formulas,
    observed: reading({
      file: true,
      jobs: [
        { job, name: 'report' },
        { job, name: 'stale' },
      ],
      node: true,
    }),
  });
  const result = await plan();
  expect(result.changes.map(({ action, item }) => [action, item])).toEqual([['remove', 'stale']]);
});

test('the plan names the job, its use and the references it waits through, and no value', async () => {
  const { inspect, plan, reporter } = fleetNode(forms.added);
  inspect();
  reporter.report({ formulas, observed: reading() });
  const view = planViewSchema.parse(planView(await plan()));
  const entry = view.run.find(({ operation }) => operation.id === jobOp);
  expect(entry?.trace).toEqual({
    at: 'recipes.nightly-report.jobs.report',
    requires: [
      {
        kind: 'file',
        step: '~/bin/report',
        through: ['recipes.report-tool.expose.command', 'use.tool.compose.nightly.with.command'],
      },
      {
        kind: 'package',
        step: 'mise:node',
        through: ['recipes.report-tool.expose.command', 'use.tool.compose.nightly.with.command'],
      },
    ],
    uses: [
      { at: 'use.tool', recipe: 'report-tool', recipeScopes: ['base'], scopes: ['base'] },
      {
        at: 'use.tool.compose.nightly',
        recipe: 'nightly-report',
        recipeScopes: ['base'],
        scopes: ['base'],
      },
    ],
  });
  const text = describePlan(view).join('\n');
  expect(text).toContain(
    '    waits for file ~/bin/report through recipes.report-tool.expose.command › use.tool.compose.nightly.with.command',
  );
  expect(text).toContain('    waits for package mise:node through');
  // The command and its arguments stay in the description, as for a job in jobs.yaml.
  expect(entry?.description).toContain('/home/user/bin/report');
  expect(entry?.description).toContain('--nightly');
});

test('a package the plan cannot judge holds the job, and the plan names it', async () => {
  const { plan, reporter } = fleetNode(forms.added);
  reporter.report({ formulas, observed: reading({ mise: false }) });
  const result = await plan();
  expect(result.held.find(({ id }) => id === jobOp)?.reason).toEqual({
    kind: 'requires-held',
    operation: nodeOp,
  });
  expect(result.run.map(({ operation }) => operation.id)).not.toContain(jobOp);
  expect(describePlan(planView(result)).join('\n')).toContain(
    `it requires ${nodeOp}, which is held`,
  );
});

test('an executable the plan cannot write holds the job, with the reason', async () => {
  const { inspect, plan, reporter } = fleetNode(forms.added);
  inspect();
  reporter.report({
    formulas,
    observed: {
      ...reading({ node: true }),
      ...Object.fromEntries([
        captured('files', { files: [{ exists: true, path: '~/bin/report', type: 'directory' }] }),
      ]),
    },
  });
  const result = await plan();
  expect(result.held.find(({ id }) => id === jobOp)?.reason).toEqual({
    kind: 'requires-held',
    operation:
      'blocked:waiting for ~/bin/report: a directory is at ~/bin/report, not a file; handspike will not replace it',
  });
  expect(describePlan(planView(result)).join('\n')).toContain(
    'waiting for ~/bin/report: a directory is at ~/bin/report, not a file; handspike will not replace it',
  );
});

test('a job with no reference and a job in jobs.yaml wait for nothing and plan as before', async () => {
  const { inspect, plan, reporter } = fleetNode('use:\n  housekeeping: {recipe: literal-job}\n', {
    'layers/base/jobs.yaml':
      'sync: {command: /bin/sync, log: "~/logs/sync.log", schedule: {everyMinutes: 15}}\n',
  });
  inspect();
  reporter.report({ formulas, observed: reading() });
  const result = await plan();
  expect(requires(result.run)).toEqual({
    'jobs.schedule:cleanup': [],
    'jobs.schedule:sync': [],
  });
  const view = planViewSchema.parse(planView(result));
  const traces = Object.fromEntries(view.run.map(({ operation, trace }) => [operation.id, trace]));
  expect(traces['jobs.schedule:sync']).toBeUndefined();
  expect(traces['jobs.schedule:cleanup']?.requires).toEqual([]);
});

test('a system job a recipe places needs the approval a jobs.yaml job needs', async () => {
  const { inspect, plan, reporter } = fleetNode(
    'use:\n  tool:\n    recipe: report-tool\n    with: {home: /home/user}\n    compose:\n      nightly: {recipe: system-report, with: {command: {ref: command}}}\n',
  );
  inspect();
  reporter.report({ formulas, observed: reading({ file: true, node: true }) });
  const plain = await plan();
  expect(plain.held).toMatchObject([{ id: jobOp, reason: { jobApproval: true } }]);
  const sudoOnly = await plan({ sudo: true });
  expect(sudoOnly.held).toMatchObject([{ id: jobOp, reason: { jobApproval: true } }]);
  expect(sudoOnly.run).toEqual([]);
  const approvalOnly = await plan({ approveJobs: true });
  expect(approvalOnly.held).toMatchObject([
    { id: jobOp, needsSudo: 'declared', reason: { kind: 'attended' } },
  ]);
  const approved = await plan({ approveJobs: true, sudo: true });
  expect(approved.held).toEqual([]);
  expect(requires(approved.run)).toEqual({ [jobOp]: [] });
});

test('an unattended job a recipe places needs one-run sudo, as a jobs.yaml job does', async () => {
  const { inspect, plan, reporter } = fleetNode(
    'use:\n  tool:\n    recipe: report-tool\n    with: {home: /home/user}\n    compose:\n      nightly: {recipe: unattended-report, with: {command: {ref: command}}}\n',
  );
  inspect();
  reporter.report({ formulas, observed: reading({ file: true, node: true }) });
  expect((await plan()).held).toMatchObject([
    { id: jobOp, needsSudo: 'declared', reason: { kind: 'attended' } },
  ]);
  const released = await plan({ sudo: true });
  expect(released.held).toEqual([]);
  expect(requires(released.run)).toEqual({ [jobOp]: [] });
});

test('two uses that produce one job name, and a use against jobs.yaml, are refused at plan time', async () => {
  const twice = fleetNode('use:\n  one: {recipe: literal-job}\n  two: {recipe: literal-job}\n');
  twice.reporter.report({ formulas, observed: reading() });
  expect(await twice.outcome()).toMatchObject({
    kind: 'refused',
    refusal: {
      detail: expect.stringContaining(
        'job cleanup is declared by use.one at recipes.literal-job.jobs.cleanup and by use.two at recipes.literal-job.jobs.cleanup',
      ),
      kind: 'planning-failed',
    },
  });
  const against = fleetNode('use:\n  one: {recipe: literal-job}\n', {
    'layers/base/jobs.yaml':
      'cleanup: {command: /bin/sync, log: "~/logs/sync.log", schedule: {everyMinutes: 15}}\n',
  });
  against.reporter.report({ formulas, observed: reading() });
  expect(await against.outcome()).toMatchObject({
    kind: 'refused',
    refusal: {
      detail: expect.stringContaining(
        'job cleanup is declared in layers/base/jobs.yaml and by use.one at recipes.literal-job.jobs.cleanup',
      ),
    },
  });
});

test('a configuration with no recipe jobs plans as before', async () => {
  const { inspect, plan, reporter } = fleetNode(
    'use:\n  tool: {recipe: report-tool, with: {home: /home/user}}\n',
  );
  inspect();
  reporter.report({ formulas, observed: reading() });
  const result = await plan();
  expect(result.run.map(({ operation }) => operation.id)).not.toContain(jobOp);
  expect(Object.values(requires(result.run)).flat()).not.toContain(jobOp);
});
