import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { hostSchema } from '../fleet/schema.js';
import { compose } from './compose.js';

// A recipe declares scheduled jobs beside its steps. The Hub places them as ordinary jobs, named
// by the job's own key, and a job waits for what the references in its text require.

function checkout(files: Record<string, string>) {
  const repo = makeScratchDirectory('recipe-jobs');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  return compose(repo, hostSchema.parse({ name: 'node-a', os: 'debian', tags: ['dev', 'ops'] }));
}

const library = `recipes:
  report-tool:
    inputs: [home]
    packages:
      jq: {manager: apt, name: jq, version: latest}
    files:
      "~/bin/report": {content: "#!/bin/sh\\njq . \\"$1\\"\\n", mode: "0755"}
    expose:
      command: {value: "\${home}/bin/report", requires: ["~/bin/report", jq]}
  nightly-report:
    inputs: [command, project]
    jobs:
      "report-\${project}":
        command: "\${command}"
        args: ["--project", "\${project}", "--shell", "$\${HOME}"]
        log: "~/logs/report-\${project}.log"
        schedule: {at: ["02:30"]}
        catchUp: true
  reporting:
    inputs: [home, project]
    use:
      tool: {recipe: report-tool, with: {home: "\${home}"}}
      nightly: {recipe: nightly-report, with: {command: {ref: tool.command}, project: "\${project}"}}
  literal-job:
    inputs: [project]
    jobs:
      "poll-\${project}":
        command: /usr/bin/true
        log: /var/log/poll.log
        schedule: {everyMinutes: 15}
        availability: unattended
`;

const forms = {
  nested: `use:
  reports: {recipe: reporting, with: {home: /home/user, project: api}}
`,
  added: `use:
  reports:
    recipe: report-tool
    with: {home: /home/user}
    compose:
      nightly: {recipe: nightly-report, with: {command: {ref: command}, project: api}}
`,
};

const fleet = (uses: string, extra: Record<string, string> = {}) =>
  checkout({ 'layers/base/recipes.yaml': library, 'layers/tag-dev/recipes.yaml': uses, ...extra });

const waits = (requires: { step: string; kind?: string }[] | undefined) =>
  requires?.map(({ step, kind }) => `${kind ?? 'step'}:${step}`);

for (const [form, uses] of Object.entries(forms)) {
  test(`${form}: the job keeps its own name, its text resolved, and waits for the executable and the package`, async () => {
    const composed = await fleet(uses);
    expect(Object.fromEntries(composed.jobs ?? [])).toEqual({
      'report-api': {
        command: '/home/user/bin/report',
        args: ['--project', 'api', '--shell', `\${HOME}`],
        log: '~/logs/report-api.log',
        schedule: { at: ['02:30'] },
        availability: 'session',
        catchUp: true,
      },
    });
    const placement = composed.nativePlacements?.jobs.get('report-api');
    expect(waits(placement?.requires)).toEqual(['file:~/bin/report', 'package:apt:jq']);
    expect(placement?.at).toBe(`recipes.nightly-report.jobs.report-\${project}`);
    // The reference that carried the requirement, the producer's first.
    expect(placement?.requires[0]?.through).toEqual([
      'recipes.report-tool.expose.command',
      form === 'nested'
        ? 'recipes.reporting.use.nightly.with.command'
        : 'use.reports.compose.nightly.with.command',
    ]);
  });
}

test('a job whose text names no reference waits for nothing and keeps its fields', async () => {
  const composed = await fleet(`use:
  poll: {recipe: literal-job, with: {project: api}}
`);
  expect(composed.jobs?.get('poll-api')).toMatchObject({
    command: '/usr/bin/true',
    availability: 'unattended',
    args: [],
  });
  expect(composed.nativePlacements?.jobs.get('poll-api')?.requires).toEqual([]);
});

test('a job a recipe declares does not take part in the names of its steps, keys and uses', async () => {
  const composed = await fleet(
    `use:
  poll: {recipe: shared-name, with: {project: api}}
`,
    {
      'layers/base/recipes.yaml': `${library}  shared-name:
    inputs: [project]
    steps:
      poll-api:
        check: 'true'
        apply: 'true'
    jobs:
      poll-api: {command: /usr/bin/true, log: /var/log/poll.log, schedule: {everyMinutes: 5}}
`,
    },
  );
  expect([...(composed.jobs?.keys() ?? [])]).toEqual(['poll-api']);
  expect([...composed.scripts.keys()]).toEqual(['poll.poll-api']);
});

test('a job is a name on the Node, so no exposed value requires it', async () => {
  await expect(
    fleet(
      `use:
  poll: {recipe: with-expose, with: {project: api}}
`,
      {
        'layers/base/recipes.yaml': `${library}  with-expose:
    inputs: [project]
    jobs:
      poll-api: {command: /usr/bin/true, log: /var/log/poll.log, schedule: {everyMinutes: 5}}
    expose:
      ready: {value: x, requires: [poll-api]}
`,
      },
    ),
  ).rejects.toThrow(/poll-api is not a step of recipe with-expose/u);
});

test('expose requires names a file by its destination, a link, and a key by its name', async () => {
  const composed = await fleet(
    `use:
  site: {recipe: owner, with: {home: ~/work}, compose: {user: {recipe: consumer, with: {value: {ref: site}}}}}
`,
    {
      'layers/base/recipes.yaml': `recipes:
  owner:
    inputs: [home]
    files:
      "\${home}/etc/app.conf": {content: "on\\n"}
      "~/etc/current": {link: ~/etc/app.conf}
      "~/etc/gone": {state: absent}
    keys:
      editor: {path: ~/.config/app/settings.json, format: json, key: [theme], hold: default, value: dark}
    expose:
      site: {value: ok, requires: ["\${home}/etc/app.conf", "~/etc/current", editor]}
  consumer:
    inputs: [value]
    steps:
      go:
        inputs: {VALUE: "\${value}"}
        check: 'true'
        apply: 'true'
    jobs:
      go-job:
        command: /usr/bin/true
        args: ["\${value}"]
        log: /var/log/go.log
        schedule: {everyMinutes: 5}
`,
    },
  );
  // The destination is the one the recipe writes, with its inputs resolved and normalized.
  expect(waits(composed.scripts.get('site.user.go')?.nativePrerequisites)).toEqual([
    'file:~/work/etc/app.conf',
    'link:~/etc/current',
    'key:site.editor',
  ]);
  expect(waits(composed.nativePlacements?.jobs.get('go-job')?.requires)).toEqual([
    'file:~/work/etc/app.conf',
    'link:~/etc/current',
    'key:site.editor',
  ]);
});

test('expose requires refuses a destination or a name the recipe does not declare, and an absent one', async () => {
  const recipe = (requires: string) => `recipes:
  owner:
    files:
      "~/etc/app.conf": {content: "on\\n"}
      "~/etc/gone": {state: absent}
    expose:
      site: {value: ok, requires: [${requires}]}
`;
  const use = 'use:\n  site: {recipe: owner}\n';
  await expect(fleet(use, { 'layers/base/recipes.yaml': recipe('"~/etc/other"') })).rejects.toThrow(
    /recipes\.owner\.expose\.site\.requires is invalid: ~\/etc\/other is not a step of recipe owner/u,
  );
  await expect(fleet(use, { 'layers/base/recipes.yaml': recipe('"~/etc/gone"') })).rejects.toThrow(
    /recipes\.owner\.expose\.site\.requires is invalid: exposed value requires file ~\/etc\/gone, which is absent/u,
  );
});

test('two uses that produce one job name are refused, naming both', async () => {
  await expect(
    fleet(`use:
  one: {recipe: literal-job, with: {project: api}}
  two: {recipe: literal-job, with: {project: api}}
`),
  ).rejects.toThrow(
    /job poll-api is declared by use\.one at recipes\.literal-job\.jobs\.poll-\$\{project\} and by use\.two at recipes\.literal-job\.jobs\.poll-\$\{project\}/u,
  );
});

test('a use and a jobs.yaml job of one name are refused, naming both', async () => {
  await expect(
    fleet(
      `use:
  one: {recipe: literal-job, with: {project: api}}
`,
      {
        'layers/host-node-a/jobs.yaml': `poll-api:
  command: /usr/bin/false
  log: /var/log/other.log
  schedule: {everyMinutes: 5}
`,
      },
    ),
  ).rejects.toThrow(
    /job poll-api is declared in layers\/host-node-a\/jobs\.yaml and by use\.one at recipes\.literal-job\.jobs\.poll-\$\{project\}/u,
  );
});

test('two tags that declare the use differently are refused, naming both scopes', async () => {
  await expect(
    fleet(
      `use:
  poll: {recipe: literal-job, with: {project: api}}
`,
      {
        'layers/tag-ops/recipes.yaml': `use:
  poll: {recipe: literal-job, with: {project: web}}
`,
      },
    ),
  ).rejects.toThrow(/tag-dev.*tag-ops|tag-ops.*tag-dev/u);
});

test('a job the configuration places is refused where the resolved text breaks a jobs.yaml rule', async () => {
  const brokenLibrary = (job: string) => `recipes:
  broken:
    inputs: [project, command]
    jobs:
${job}
`;
  const use = `use:
  one: {recipe: broken, with: {project: Api, command: /usr/bin/true}}
`;
  const refused = (job: string, uses = use) =>
    fleet(uses, { 'layers/base/recipes.yaml': brokenLibrary(job) });
  const base = `        log: /var/log/x.log
        schedule: {everyMinutes: 5}`;
  await expect(
    refused(`      "poll-\${project}":\n        command: /usr/bin/true\n${base}`),
  ).rejects.toThrow(
    /recipes\.yaml: use\.one at recipes\.broken\.jobs\.poll-\$\{project\} is invalid: the job name "poll-Api" must start with a lowercase letter/u,
  );
  await expect(
    refused(
      `      ok:\n        command: "\${command}"\n${base}`,
      `use:\n  one: {recipe: broken, with: {project: a, command: bin/report}}\n`,
    ),
  ).rejects.toThrow(
    /recipes\.yaml: use\.one at recipes\.broken\.jobs\.ok is invalid: command: command must be an absolute path/u,
  );
  await expect(
    refused(
      `      ok:\n        command: "~/bin/report"\n${base}`,
      `use:\n  one: {recipe: broken, with: {project: a, command: x}}\n`,
    ),
  ).rejects.toThrow(
    /recipes\.broken\.jobs\.ok is invalid: command: command must be an absolute path/u,
  );
  await expect(
    refused(
      `      ok:\n        command: /usr/bin/true\n        log: /var/log/x.log\n        schedule: {everyMinutes: 7}`,
      `use:\n  one: {recipe: broken, with: {project: a, command: x}}\n`,
    ),
  ).rejects.toThrow(/recipes\.broken\.jobs\.ok: schedule\.everyMinutes/u);
  await expect(
    refused(
      `      ok:\n        command: /usr/bin/true\n        retries: 3\n${base}`,
      `use:\n  one: {recipe: broken, with: {project: a, command: x}}\n`,
    ),
  ).rejects.toThrow(/recipes\.broken\.jobs\.ok: job Unrecognized key: "retries"/u);
  await expect(
    refused(
      `      ok:\n        command: /usr/bin/true\n        account: svc\n        log: ~/x.log\n        schedule: {everyMinutes: 5}`,
      `use:\n  one: {recipe: broken, with: {project: a, command: x}}\n`,
    ),
  ).rejects.toThrow(
    /recipes\.yaml: use\.one at recipes\.broken\.jobs\.ok is invalid: .*absolute log path/u,
  );
});
