import type { Database } from 'bun:sqlite';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { describePlan } from '@handspike/api/describe.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, onTestFinished, test } from 'vite-plus/test';

import { accessFixture } from '../access/fixture.js';
import { at } from '../apply/fixture.js';
import { planNode, planView } from '../apply/plan.js';
import { recordAccessRoute } from '../database/access-routes.js';
import { openDatabase } from '../database/open.js';
import {
  allFormulas,
  captured,
  clientCheckout,
  clientsProcedure,
  guideBlock,
  guideCheckout,
  guideClient,
  observedFiles,
  toolRecipe,
} from '../rollouts/fixture.js';
import { readyNode } from './fixture.js';
import { describeProcedurePlan, planProcedure } from './plan.js';

// Planning a procedure with rollout stages: docs/procedures.md, "How a rollout stage runs" and
// "Review the plan".

const version = '0.4.0';
const nodeA = nodeIdentitySchema.parse('node-a');
const nodeB = nodeIdentitySchema.parse('node-b');
const recipes = 'layers/base/recipes.yaml';
const update = 'fleet/procedures/update.yaml';
let database: Database;

beforeEach(() => {
  database = openDatabase(join(makeScratchDirectory('hub-rollout-plan'), 'hub.db'));
  onTestFinished(() => database.close());
});

const ready = (node: typeof nodeA, files: Readonly<Record<string, string>> = {}) => {
  const agent = readyNode(database, node, { formulas: allFormulas });
  agent.report({ formulas: allFormulas, observed: observedFiles(files) });
  return agent;
};

const plan = async (checkout: string, from?: string) =>
  planProcedure({ checkout, database, version }, { from, inputs: new Map(), procedure: 'update' });
const text = async (checkout: string) => describeProcedurePlan(await plan(checkout)).join('\n');
const digest = async (checkout: string) => (await plan(checkout)).digest;

function edit(checkout: string, file: string, content: string) {
  mkdirSync(dirname(join(checkout, file)), { recursive: true });
  writeFileSync(join(checkout, file), content);
}

const lists = (...entries: readonly string[]) =>
  `stages: [{name: clients, on: {tag: client}, rollout: [${entries.join(', ')}]}]`;

test('the plan shows each Node’s listed declarations, and the change each makes as of its latest report', async () => {
  ready(nodeA);
  ready(nodeB, { '~/tool': 'v1' });
  const planned = await plan(clientCheckout({ 'layers/base/files/.other': 'other' }));
  expect(planned.warnings).toEqual([]);
  expect(planned.stages).toMatchObject([
    {
      name: 'clients',
      nodes: [
        {
          listed: [{ changes: [{ description: expect.any(String) }], name: 'file ~/tool' }],
          node: 'node-a',
          steps: [],
        },
        { listed: [{ changes: [], name: 'file ~/tool' }], node: 'node-b', steps: [] },
      ],
    },
  ]);
  const shown = describeProcedurePlan(planned).join('\n');
  expect(shown).toMatch(/node-a\n {4}file ~\/tool \(.*\): write/u);
  expect(shown).toMatch(/node-b\n {4}file ~\/tool \(.*\): no change/u);
  expect(shown).not.toContain('.other');
});

test('a Node the Hub cannot plan for shows its declarations, and a warning that names it', async () => {
  ready(nodeA);
  const planned = await plan(clientCheckout());
  expect(planned.stages[0]?.nodes[1]).toMatchObject({
    listed: [{ name: 'file ~/tool' }],
    node: 'node-b',
  });
  expect(planned.stages[0]?.nodes[1]?.listed?.[0]).not.toHaveProperty('changes');
  expect(planned.warnings).toContainEqual(
    expect.stringMatching(/^node-b: .*cannot preview.*stage clients.*never reported/u),
  );
  expect(describeProcedurePlan(planned).join('\n')).toMatch(
    /node-b\n {4}file ~\/tool \(.*\): not previewed/u,
  );
});

test('the last stage’s Nodes need not be Ready, and an earlier stage’s must be', async () => {
  ready(nodeA);
  expect((await plan(clientCheckout())).warnings.join('\n')).toMatch(
    /node-b is not Ready.*finishes without it/u,
  );
  const checkout = clientCheckout({
    [update]: `${clientsProcedure}  - {name: after, on: {node: node-a}, steps: [{name: s, apply: x}]}\n`,
  });
  const { warnings } = await plan(checkout);
  expect(warnings).toContainEqual(
    expect.stringMatching(/^node-b is not Ready: it is unpaired\.$/u),
  );
});

test('the digest binds each listed declaration as each Node composes it, and nothing else', async () => {
  const checkout = clientCheckout({ 'layers/base/files/.other': 'other' });
  const before = await digest(checkout);
  ready(nodeA, { '~/tool': 'x' });
  edit(checkout, 'layers/base/files/.other', 'changed');
  edit(checkout, 'layers/base/scripts.yaml', 'own: {check: x, apply: y}\n');
  expect(await digest(checkout)).toBe(before);
  edit(checkout, recipes, toolRecipe('v2'));
  const edited = await digest(checkout);
  expect(edited).not.toBe(before);
  edit(checkout, 'layers/host-node-b/files.yaml', '"~/more": {state: absent}\n');
  expect(await digest(checkout)).toBe(edited);
  edit(checkout, update, lists('{use: tool}', '{file: "~/more"}'));
  expect(await digest(checkout)).not.toBe(edited);
});

/** A use `conf` whose declarations take `bound`, which can wait for a step of `tool`. */
const placed = (bound: string) => `recipes:
  tool:
    steps: {backup: {check: test -f backup, apply: touch backup}}
    expose: {text: {value: v1, requires: [backup]}}
  conf:
    inputs: [text]
    files: {"~/.placed": {content: "\${text}"}}
    keys: {theme: {path: ~/.app.json, format: json, key: [theme], hold: enforce, value: "\${text}"}}
    jobs: {nightly: {command: /usr/bin/true, args: ["\${text}"], log: ~/j.log, schedule: {everyMinutes: 15}}}
use:
  tool: {recipe: tool}
  conf: {recipe: conf, with: {text: ${bound}}}
`;

test.each(['file: "~/.placed"', 'key: conf.theme', 'job: nightly'])(
  'the digest binds what a listed declaration waits for: %s',
  async (entry) => {
    const checkout = clientCheckout({
      [recipes]: placed('{ref: tool.text}'),
      [update]: lists(`{${entry}}`),
    });
    const before = await digest(checkout);
    edit(checkout, recipes, placed('v1'));
    expect(await digest(checkout)).not.toBe(before);
  },
);

test('a procedure’s plan is refused while another procedure’s list breaks a rule', async () => {
  const checkout = clientCheckout({
    'fleet/procedures/other.yaml': lists('{file: "~/tool"}'),
  });
  await expect(plan(checkout)).rejects.toThrow(/is also listed by stage clients of procedure/u);
});

const jobs = `own: {command: /usr/bin/true, log: ~/own.log, schedule: {everyMinutes: 15}}
other: {command: /usr/bin/true, account: backup, availability: unattended, log: /var/log/b.log, schedule: {at: ["02:00"]}}
`;

test('the plan marks a job change, a job for another account and a network change', async () => {
  const agent = ready(nodeA);
  agent.report({
    formulas: allFormulas,
    observed: {
      jobs: captured('jobs', { accounts: ['backup'], rows: [], session: true, zone: 'UTC' }),
    },
  });
  const checkout = clientCheckout({
    'layers/base/jobs.yaml': jobs,
    'layers/base/scripts.yaml': 'route: {changesNetwork: true, check: x, apply: y}\n',
    [update]:
      'stages: [{name: only, on: {node: node-a}, rollout: [{job: own}, {job: other}, {step: route}]}]',
  });
  const planned = await plan(checkout);
  const [node] = planned.stages[0]!.nodes;
  expect(
    Object.fromEntries(node!.listed!.map(({ changes, name }) => [name, changes?.[0]])),
  ).toMatchObject({
    'job other': { job: 'backup' },
    'job own': { job: 'managed' },
    'step route': { network: 'agent' },
  });
  const shown = describeProcedurePlan(planned).join('\n');
  expect(shown).toMatch(/job own .*\[changes a scheduled job\]/u);
  expect(shown).toMatch(/job other .*\[a recurring command as backup\]/u);
  expect(shown).toMatch(/changes the network, then must pass a fresh Agent connection/u);
  // An unattended job is installed by root.
  expect(planned.warnings).toContainEqual(
    expect.stringMatching(/node-a: job other of stage only needs full passwordless sudo/u),
  );
  agent.answerSudo({ fullPasswordlessSudo: 'allowed' });
  expect((await plan(checkout)).warnings).toEqual([]);
});

const only = (entry: string) => `stages: [{name: only, on: {node: node-a}, rollout: [${entry}]}]`;

test('a network change on a Node that needs the operator’s identity file is refused', async () => {
  ready(nodeA);
  recordAccessRoute(database, nodeA, (await accessFixture()).ssh);
  const checkout = clientCheckout({
    'layers/base/packages.yaml': 'items: [{manager: apt, name: ufw}]\n',
    'layers/base/scripts.yaml': 'route: {changesNetwork: true, check: x, apply: y}\n',
    [update]: only('{step: route}'),
  });
  await expect(plan(checkout)).rejects.toThrow(
    /step route of stage only changes the network of node-a.*identity file/u,
  );
  edit(checkout, update, only('{package: "apt:ufw"}'));
  await expect(plan(checkout)).rejects.toThrow(
    /package apt:ufw of stage only changes the network/u,
  );
  edit(checkout, update, only('{use: tool}'));
  expect((await plan(checkout)).stages).toHaveLength(1);
});

const chained = `producer: {outputs: [o], check: x, apply: y}
consumer: {inputs: {O: {step: producer, output: o}}, check: x, apply: y}
`;

test('the plan warns of a listed declaration that waits for unlisted work, unless an earlier stage does it', async () => {
  ready(nodeA);
  const checkout = clientCheckout({
    'layers/base/scripts.yaml': chained,
    [update]: 'stages: [{name: only, on: {node: node-a}, rollout: [{step: consumer}]}]',
  });
  expect((await plan(checkout)).warnings).toEqual([
    expect.stringMatching(
      /^node-a: step consumer of stage only cannot be delivered: it waits for work this stage does not list: check producer.*Apply node-a first/u,
    ),
  ]);
  edit(
    checkout,
    update,
    'stages: [{name: first, on: {node: node-a}, rollout: [{step: producer}]}, {name: only, on: {node: node-a}, rollout: [{step: consumer}]}]',
  );
  expect((await plan(checkout)).warnings).toEqual([]);
});

test('a secret or a control character in a listed declaration is not shown as it is', async () => {
  ready(nodeA);
  const checkout = clientCheckout({
    'layers/base/scripts.yaml':
      'own: {inputs: {API_TOKEN: plain-words-9317, NOTE: "a\\u001b[2Jb"}, check: x, apply: y}\n',
    [update]: 'stages: [{name: only, on: {node: node-a}, rollout: [{step: own}]}]',
  });
  const shown = await text(checkout);
  expect(shown).toContain('step own');
  const all = `${shown}${JSON.stringify(await plan(checkout))}`;
  expect(all).not.toContain('plain-words-9317');
  // A fleet variable with a sensitive name is hidden wherever its value lands.
  expect(all).not.toContain('other-words-4242');
  expect(shown).not.toContain('\u001B');
});

test('the value of a listed setting whose own key is sensitive is redacted in both outputs', async () => {
  ready(nodeA);
  const checkout = clientCheckout({
    'layers/base/keys.yaml':
      'login: {path: ~/.app.json, format: json, key: [api-token], hold: enforce, value: plain-words-9317}\n',
    [update]: 'stages: [{name: only, on: {node: node-a}, rollout: [{key: login}]}]',
  });
  expect(await text(checkout)).toContain('key login (enforce "<redacted');
  expect(`${await text(checkout)}${JSON.stringify(await plan(checkout))}`).not.toContain(
    'plain-words-9317',
  );
});

/** The plan of a stage that lists `entry`, as text and as JSON, on a fleet with these files. */
async function bothOutputs(entry: string, files: Readonly<Record<string, string>>) {
  ready(nodeA).report({
    formulas: allFormulas,
    observed: { jobs: captured('jobs', { accounts: [], rows: [], session: true, zone: 'UTC' }) },
  });
  const checkout = clientCheckout({ [update]: only(entry), ...files });
  return `${await text(checkout)}\n${JSON.stringify(await plan(checkout))}`;
}
const takesPassword = {
  job: {
    [recipes]: `recipes:
  service:
    inputs: [word]
    jobs: {report: {command: /usr/bin/report, args: ["\${word}"], log: ~/r.log, schedule: {everyMinutes: 15}}}
use: {service: {recipe: service, with: {word: "\${db.password}"}}}
`,
  },
  key: {
    'layers/base/keys.yaml': `report: {path: ~/.app.json, format: json, key: [dsn], hold: enforce, value: "\${db.password}"}\n`,
  },
};

test.each([
  ['a quote', 'key', 'plain"words9317'],
  ['a backslash', 'key', String.raw`plain\words9317`],
  ['a line break', 'key', 'plain\nwords9317'],
  ['a quote', 'job', 'plain"words9317'],
  ['a backslash', 'job', String.raw`plain\words9317`],
] as const)(
  'a sensitive variable that holds %s is redacted in both outputs of a listed %s',
  async (_what, kind, password) => {
    const shown = await bothOutputs(`{${kind}: report}`, {
      ...takesPassword[kind],
      'layers/base/variables.yaml': `db: {password: ${JSON.stringify(password)}}\n`,
    });
    expect(shown).toContain('<redacted');
    expect(shown).not.toContain('words9317');
  },
);

const keyed = (key: string, value: string) =>
  `login: {path: ~/.app.json, format: json, key: [${key}], hold: enforce, value: ${value}}\n`;

test.each([
  ['under a sensitive key', keyed('api-token', '73914682')],
  ['in a list under a sensitive key', keyed('api-token', '[73914682]')],
  ['in a map under a sensitive key', keyed('api-token', '{pin: 73914682}')],
  ['under a sensitive key inside the value', keyed('login', '{password: {pins: [73914682]}}')],
])('a number %s is redacted in both outputs', async (_what, keys) => {
  const shown = await bothOutputs('{key: login}', { 'layers/base/keys.yaml': keys });
  expect(shown).toContain('<redacted');
  expect(shown).not.toContain('73914682');
});

test.each([
  ['in a map', keyed('api-token', '{pin: "73914682"}')],
  ['in a list in a map', keyed('api-token', '{pins: ["73914682"]}')],
])('text %s under a sensitive key is redacted in both outputs', async (_what, keys) => {
  const shown = await bothOutputs('{key: login}', { 'layers/base/keys.yaml': keys });
  expect(shown).toContain('<redacted');
  expect(shown).not.toContain('73914682');
});

test.each([
  ['text', '"words9317"'],
  ['a number', '73914682'],
])(
  '%s under a sensitive name inside a setting has one fingerprint in both outputs',
  async (_what, value) => {
    const shown = await bothOutputs('{key: login}', {
      'layers/base/keys.yaml': keyed('login', `{password: ${value}}`),
    });
    // Neither output holds the value, so each shows it as the one marker.
    expect(shown).not.toContain(value.replaceAll('"', ''));
    expect(new Set(shown.match(/<redacted \w+>/g)).size).toBe(1);
  },
);

test('a pointer to a secret under a sensitive key shows as it is', async () => {
  const shown = await bothOutputs('{key: login}', {
    'layers/base/keys.yaml': keyed('api-token', '{pin: "op://vault/item/pin"}'),
  });
  expect(shown).toContain('op://vault/item/pin');
});

test.each([
  ['taken from', `"\${db.password}"`],
  ['equal to', '{port: 73914682}'],
])('a number %s a sensitive variable is redacted in both outputs', async (_what, value) => {
  const shown = await bothOutputs('{key: login}', {
    'layers/base/keys.yaml': keyed('login', value),
    'layers/base/variables.yaml': 'db: {password: 73914682}\n',
  });
  expect(shown).toContain('<redacted');
  expect(shown).not.toContain('73914682');
});

test('a number and a boolean that are no secret show as they are', async () => {
  const shown = await bothOutputs('{key: login}', {
    'layers/base/keys.yaml': keyed('login', '{password: true, port: 8080}'),
    'layers/base/variables.yaml': 'db: {password: 80}\n',
  });
  expect(shown).toContain('"value":{"password":true,"port":8080}');
});

test('a sensitive variable that contains another is redacted whole', async () => {
  const shown = await bothOutputs('{step: own}', {
    'layers/base/scripts.yaml': `own: {inputs: {NOTE: "\${db.token}"}, check: x, apply: y}\n`,
    'layers/base/variables.yaml': 'db: {password: acme, token: acme-tail4242}\n',
  });
  expect(shown).toMatch(/NOTE=<redacted \w+>\)/u);
  expect(shown).not.toContain('tail4242');
});

test('the rollout example of docs/procedures.md plans and holds as the guide shows it', async () => {
  const checkout = guideCheckout();
  ready(nodeA);
  const agent = readyNode(database, nodeB, { formulas: allFormulas });
  agent.report({ formulas: allFormulas, observed: await guideClient(checkout, 'node-b') });
  agent.answerSudo({ fullPasswordlessSudo: 'allowed' });
  const planned = await planProcedure(
    { checkout, database, version },
    { from: undefined, inputs: new Map(), procedure: 'update-service' },
  );
  expect(`${describeProcedurePlan(planned).join('\n')}\n`).toContain(
    guideBlock('Stage clients:\n  node-b\n    file'),
  );
  const node = await planNode({ checkout, database, now: () => at(5) }, nodeB, 'operator');
  if (node.kind !== 'planned') {
    throw new Error(JSON.stringify(node.refusal));
  }
  expect(`${describePlan(planView(node.plan)).join('\n')}\n`).toContain(
    guideBlock('Held, not sent'),
  );
});
