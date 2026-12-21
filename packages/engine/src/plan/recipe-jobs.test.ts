import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { sha256 } from '../capture/files.js';
import type { CaptureOutcome } from '../capture/types.js';
import { scriptedExecutor } from '../executor/scripted.js';
import { hostSchema } from '../fleet/schema.js';
import { runOperations } from '../formula/run.js';
import { builtInFormulas } from '../formulas/index.js';
import { scriptDigest, scriptThing } from '../formulas/scripts.js';
import { jobDigest } from '../jobs/schema.js';
import { compose } from '../layers/compose.js';
import type { Composed } from '../layers/compose.js';
import { handspikeMiseFile } from '../packages/mise.js';
import { selectionDigest } from '../packages/selection.js';
import { plan } from './index.js';
import { planRun } from './run.js';

// A job a recipe places waits for the executable and the package its references require, through
// the ordinary run. A requirement the plan finds already true is dropped, and one it cannot plan
// holds the job.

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
        log: "~/logs/report.log"
        schedule: {at: ["02:30"]}
  unrelated:
    jobs:
      cleanup: {command: /usr/bin/true, log: "~/logs/cleanup.log", schedule: {everyMinutes: 30}}
  notify:
    inputs: [command]
    steps:
      send:
        inputs: {COMMAND: "\${command}"}
        check: 'true'
        apply: 'true'
use:
  housekeeping: {recipe: unrelated}
  tool:
    recipe: report-tool
    with: {home: /home/user}
    compose:
      nightly: {recipe: nightly-report, with: {command: {ref: command}}}
      notice: {recipe: notify, with: {command: {ref: command}}}
`;

const home = '/home/user';
const file = 'files.file:~/bin/report';
const node = 'packages.item:mise:node';
const job = 'jobs.schedule:report';

async function fleet(extra: Record<string, string> = {}) {
  const dir = makeScratchDirectory('plan-recipe-jobs');
  for (const [path, text] of Object.entries({ 'layers/base/recipes.yaml': recipes, ...extra })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return compose(dir, hostSchema.parse({ name: 'node-a', os: 'debian' }));
}

const captured = (provider: string, data: unknown): [string, CaptureOutcome] => [
  provider,
  { provider, status: 'captured', summary: '', data },
];

type Settled = { file?: boolean | 'directory'; node?: boolean; jobs?: string[]; steps?: boolean };

/** The Node, with each part of the recipe settled or not. */
function observed(composed: Composed, settled: Settled = {}) {
  const installed = settled.node ?? false;
  const mise = {
    installed: true,
    writable: true,
    markers: [],
    selection: selectionDigest(composed.packages, 'mise'),
    rows: installed
      ? [
          {
            manager: 'mise',
            name: 'node',
            versions: ['22.4.1'],
            reason: 'direct',
            outdated: false,
            declared: true,
            installedByHandspike: true,
          },
        ]
      : [],
    tools: installed
      ? [
          {
            name: 'node',
            files: [handspikeMiseFile],
            source: handspikeMiseFile,
            requested: '22',
            met: true,
            prunable: [],
          },
        ]
      : [],
    checks: installed
      ? [
          {
            item: { manager: 'mise', name: 'node', state: 'present', version: '22' },
            versions: ['22.4.1'],
            installedByHandspike: true,
          },
        ]
      : [],
  };
  const present =
    settled.file === 'directory'
      ? [{ path: '~/bin/report', exists: true, type: 'directory' }]
      : settled.file
        ? [{ path: '~/bin/report', exists: true, sha256: sha256(script), mode: 0o755 }]
        : [];
  const steps = settled.steps
    ? [...composed.scripts.values()].map(
        ({
          needsFacts: _f,
          prerequisites: _p,
          packagePrerequisites: _k,
          nativePrerequisites: _n,
          ...step
        }) => ({
          digest: scriptDigest(step),
          status: 'settled',
          thing: scriptThing(step.name),
        }),
      )
    : [];
  const rows = (settled.jobs ?? []).map((name) => ({
    name,
    installation: 'abc',
    installedAt: '2026-12-16T01:00:00.000Z',
    schedule: composed.jobs?.get(name)?.schedule ?? { everyMinutes: 5 },
    digest: composed.jobs?.has(name) ? jobDigest(composed.jobs.get(name)!) : 'f'.repeat(64),
    registered: true,
    system: false,
  }));
  return new Map([
    captured('files', { files: present }),
    captured('keys', { keys: [] }),
    captured('scripts', { steps }),
    captured('packages', {
      installed: false,
      writable: false,
      otherOwner: false,
      rows: [],
      selection: selectionDigest(composed.packages, 'brew'),
      checks: [],
      markers: [],
      mise,
    }),
    captured('jobs', { zone: 'UTC', session: true, rows }),
  ]);
}

const requirements = (changes: Awaited<ReturnType<typeof plan>>) =>
  Object.fromEntries(planRun(changes).map(({ id, requires }) => [id, requires]));

test('on a fresh Node the job waits for the executable and the package in the same run', async () => {
  const composed = await fleet();
  const changes = await plan(composed, observed(composed), undefined, home);
  expect(requirements(changes)).toMatchObject({ [job]: [file, node], [file]: [], [node]: [] });
  // Jobs keep the last place in a run. The requirements make the job wait for the other two.
  expect(planRun(changes).map(({ id }) => id)).toEqual([
    file,
    expect.stringContaining('scripts.step:'),
    node,
    'jobs.schedule:cleanup',
    job,
  ]);
  expect(changes.find(({ item }) => item === 'report')).toMatchObject({ action: 'install' });
});

test('a settled executable and package leave only the job, which plans normally', async () => {
  const composed = await fleet();
  const changes = await plan(
    composed,
    observed(composed, { file: true, node: true }),
    undefined,
    home,
  );
  expect(requirements(changes)).toMatchObject({ [job]: [] });
  expect(Object.keys(requirements(changes))).not.toContain(file);
  expect(Object.keys(requirements(changes))).not.toContain(node);
});

test('with the package installed, the job waits only for the executable', async () => {
  const composed = await fleet();
  const changes = await plan(composed, observed(composed, { node: true }), undefined, home);
  expect(requirements(changes)).toMatchObject({ [job]: [file], [file]: [] });
});

test('a clean repeat plans nothing, and a job a recipe names is not planned for removal', async () => {
  const composed = await fleet();
  const settled = observed(composed, {
    file: true,
    node: true,
    steps: true,
    jobs: ['report', 'cleanup'],
  });
  expect(await plan(composed, settled, undefined, home)).toEqual([]);
  const other = observed(composed, {
    file: true,
    node: true,
    steps: true,
    jobs: ['report', 'cleanup', 'stale'],
  });
  expect(
    (await plan(composed, other, undefined, home)).map(({ action, item }) => [action, item]),
  ).toEqual([['remove', 'stale']]);
});

test('an executable the plan cannot write holds the job, with the reason', async () => {
  const composed = await fleet();
  const changes = await plan(
    composed,
    observed(composed, { file: 'directory', node: true }),
    undefined,
    home,
  );
  expect(changes.find(({ provider }) => provider === 'files')).toMatchObject({ action: 'missing' });
  expect(changes.find(({ item }) => item === 'report')?.hold).toBe(
    'blocked:waiting for ~/bin/report: a directory is at ~/bin/report, not a file; handspike will not replace it',
  );
});

test('a job in a plan of the jobs alone leaves its requirements out', async () => {
  const composed = await fleet();
  const changes = await plan(composed, observed(composed), ['jobs'], home);
  expect(planRun(changes, ['jobs']).map(({ id, requires }) => [id, requires])).toEqual([
    ['jobs.schedule:cleanup', []],
    [job, []],
  ]);
});

test('a job whose text names no reference waits for nothing, in a recipe and in jobs.yaml', async () => {
  const composed = await fleet({
    'layers/base/jobs.yaml': `sync: {command: /bin/sync, log: /var/log/sync.log, schedule: {everyMinutes: 15}}\n`,
  });
  const changes = await plan(composed, observed(composed), undefined, home);
  expect(requirements(changes)).toMatchObject({
    'jobs.schedule:cleanup': [],
    'jobs.schedule:sync': [],
  });
});

test('a step waits for the file and the package its reference requires', async () => {
  const composed = await fleet();
  const changes = await plan(composed, observed(composed), undefined, home);
  expect(requirements(changes)[scriptThing('tool.notice.send')]?.toSorted()).toEqual([file, node]);
});

test('a failed executable write skips the job, naming the write', async () => {
  const scratchHome = makeScratchDirectory('plan-recipe-jobs-home');
  // A file where the executable's folder belongs, which capture did not look at.
  writeFileSync(join(scratchHome, 'bin'), 'not a folder\n');
  const composed = await fleet({
    'layers/base/recipes.yaml': `recipes:
  report-tool:
    inputs: [home]
    files:
      "~/bin/report": {content: "#!/bin/sh\\necho report\\n", mode: "0755"}
    expose:
      command: {value: "\${home}/bin/report", requires: ["~/bin/report"]}
  nightly-report:
    inputs: [command]
    jobs:
      report: {command: "\${command}", log: "~/logs/report.log", schedule: {at: ["02:30"]}}
use:
  tool:
    recipe: report-tool
    with: {home: ${scratchHome}}
    compose:
      nightly: {recipe: nightly-report, with: {command: {ref: command}}}
`,
  });
  const changes = await plan(composed, observed(composed), undefined, scratchHome);
  const run = planRun(changes);
  expect(run.map(({ id, requires }) => [id, requires])).toEqual([
    [file, []],
    [job, [file]],
  ]);
  const results = await runOperations(
    {
      executor: scriptedExecutor(scratchHome),
      formulas: builtInFormulas,
      backupDir: join(scratchHome, '.backups'),
      secrets: [],
      starting: async () => {},
    },
    run,
  );
  expect(results.map(({ status, detail }) => [status, detail])).toEqual([
    ['failed', expect.any(String)],
    ['skipped', `requires ${file}, which failed`],
  ]);
});

const ownerRecipes = `recipes:
  owner:
    inputs: [home]
    files:
      "\${home}/etc/app.conf": {content: "on\\n"}
    keys:
      editor: {path: ~/.config/app/settings.json, format: json, key: [theme], hold: default, value: dark}
    expose:
      site: {value: ok, requires: ["\${home}/etc/app.conf", editor]}
  consumer:
    inputs: [value]
    steps:
      go:
        inputs: {VALUE: "\${value}"}
        check: 'true'
        apply: 'true'
    jobs:
      go-job: {command: /usr/bin/true, args: ["\${value}"], log: /var/log/go.log, schedule: {everyMinutes: 5}}
use:
  site:
    recipe: owner
    with: {home: ~/work}
    compose:
      user: {recipe: consumer, with: {value: {ref: site}}}
`;

test('a step and a job wait for the file and the key an exposed value requires', async () => {
  const composed = await fleet({ 'layers/base/recipes.yaml': ownerRecipes });
  const conf = 'files.file:~/work/etc/app.conf';
  const changes = await plan(composed, observed(composed), undefined, home);
  const run = requirements(changes);
  const key = 'settings.key:["~/.config/app/settings.json",["theme"]]';
  expect(run).toMatchObject({
    [conf]: [],
    [key]: [],
    [scriptThing('site.user.go')]: [conf, key],
    'jobs.schedule:go-job': [conf, key],
  });
});
