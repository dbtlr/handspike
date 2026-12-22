import type { Database } from 'bun:sqlite';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { permissionKey } from '@handspike/engine/inventory/permissions.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, onTestFinished, test, vi } from 'vite-plus/test';

import { accessFixture } from '../access/fixture.js';
import { at } from '../apply/fixture.js';
import { recordAccessRoute } from '../database/access-routes.js';
import { openDatabase } from '../database/open.js';
import { sshRoutes } from '../database/ssh-routes.js';
import { failedNetworkChange } from '../network/fixture.js';
import { guideBlock } from '../rollouts/fixture.js';
import { procedureCheckout, readyNode, updateProcedure } from './fixture.js';
import { composeProcedure, describeProcedurePlan, planProcedure } from './plan.js';
import type { ProcedureRequest } from './plan.js';

// Planning a procedure: docs/procedures.md, "Review the plan".

const version = '0.4.0';
const nodeA = nodeIdentitySchema.parse('node-a');
const nodeB = nodeIdentitySchema.parse('node-b');

let database: Database;

beforeEach(() => {
  database = openDatabase(join(makeScratchDirectory('hub-procedure-plan'), 'hub.db'));
  onTestFinished(() => database.close());
});

const plan = async (
  checkout: string,
  {
    inputs = { version: '2.4.0' },
    ...request
  }: Partial<Omit<ProcedureRequest, 'inputs'>> & {
    readonly inputs?: Readonly<Record<string, string>>;
  } = {},
) =>
  planProcedure(
    { checkout, database, version },
    { from: undefined, inputs: new Map(Object.entries(inputs)), procedure: 'update', ...request },
  );

const digest = async (checkout: string, request?: Parameters<typeof plan>[1]) =>
  (await plan(checkout, request)).digest;

/** A checkout whose only procedure has one stage on node-a with these steps. */
const oneStage = (steps: string) =>
  procedureCheckout({
    'fleet/procedures/update.yaml': `inputs: [version]\nstages: [{name: only, on: {node: node-a}, steps: [${steps}]}]`,
  });

function edit(checkout: string, file: string, text: string) {
  mkdirSync(dirname(join(checkout, file)), { recursive: true });
  writeFileSync(join(checkout, file), text);
}

test('the plan shows each stage in order with its Nodes and steps, and marks each action', async () => {
  readyNode(database, nodeA);
  readyNode(database, nodeB);
  const planned = await plan(procedureCheckout());
  expect(planned).toEqual({
    digest: expect.stringMatching(/^[0-9a-f]{64}$/u),
    from: 'server',
    inputs: { version: '2.4.0' },
    procedure: 'update',
    stages: [
      {
        name: 'server',
        nodes: [
          {
            node: 'node-a',
            steps: [
              {
                action: false,
                apply: 'touch installed',
                check: 'test -f installed || exit 1',
                description: 'check install and run apply if needed (user, check as user)',
                inputs: { VERSION: '2.4.0' },
                name: 'install',
              },
              {
                action: true,
                apply: 'migrate',
                description: 'run migrate once (user)',
                inputs: {},
                name: 'migrate',
              },
            ],
          },
        ],
      },
      {
        name: 'clients',
        nodes: [
          {
            node: 'node-b',
            steps: [
              {
                action: true,
                apply: 'install',
                description: 'run install once (user)',
                inputs: { PORT: '8080', VERSION: '2.4.0' },
                name: 'install',
              },
            ],
          },
        ],
      },
    ],
    warnings: [],
  });
  const lines = describeProcedurePlan(planned);
  expect(lines.join('\n')).toMatch(/version=2\.4\.0[^]*server[^]*node-a[^]*clients[^]*node-b/u);
  expect(lines.find((line) => line.includes('migrate'))).toContain('action');
  expect(lines.find((line) => line.includes('check install'))).not.toContain('action');
  expect(lines.at(-1)).toContain(planned.digest);
});

test.each([
  ['an input the procedure does not declare', { inputs: { other: 'x', version: '1' } }, /other/u],
  ['a declared input with no value', { inputs: {} }, /version.*--with version=/u],
  ['a stage the procedure does not have', { from: 'nowhere' }, /nowhere.*server, clients/u],
  ['a procedure the fleet does not have', { procedure: 'backup' }, /No procedure named "backup"/u],
])('%s is refused', async (_what, request, message) => {
  await expect(plan(procedureCheckout(), request)).rejects.toThrow(message);
});

test('an empty value is a value', async () => {
  expect((await plan(procedureCheckout(), { inputs: { version: '' } })).inputs).toEqual({
    version: '',
  });
});

test('a stage that selects no Node is refused, but not one before the stage the run starts from', async () => {
  const checkout = procedureCheckout({
    'fleet/procedures/update.yaml': updateProcedure.replace('node: node-a', 'node: node-z'),
  });
  await expect(plan(checkout)).rejects.toThrow(/stage server: selects no Node/u);
  expect((await plan(checkout, { from: 'clients' })).stages.map(({ name }) => name)).toEqual([
    'clients',
  ]);
});

test('with a stage to start from, the whole file must still be valid', async () => {
  const checkout = procedureCheckout({
    'fleet/procedures/update.yaml': updateProcedure.replace('apply: migrate', 'state: absent'),
  });
  await expect(plan(checkout, { from: 'clients' })).rejects.toThrow(/stage server, step migrate/u);
});

test('the digest binds the input values, the first stage, the Nodes and each step as a Node receives it', async () => {
  const checkout = procedureCheckout();
  const before = await digest(checkout);
  expect(await digest(checkout)).toBe(before);
  expect(await digest(checkout, { inputs: { version: '2.4.1' } })).not.toBe(before);
  expect(await digest(checkout, { from: 'clients' })).not.toBe(before);
  // Starting from the first stage is the same run as starting from the start.
  expect(await digest(checkout, { from: 'server' })).toBe(before);

  const changes: [string, string][] = [
    [
      'fleet/procedures/update.yaml',
      updateProcedure.replace('touch installed', 'touch  installed'),
    ],
    ['fleet/procedures/update.yaml', updateProcedure.replace('name: migrate,', 'name: moved,')],
    ['fleet/procedures/update.yaml', updateProcedure.replace('name: clients', 'name: others')],
    ['fleet/hosts/node-c.yaml', 'name: node-c\nos: debian\ntags: [client]\n'],
    ['layers/base/variables.yaml', 'port: 8081\n'],
    ['layers/host-node-b/variables.yaml', 'port: 9090\n'],
  ];
  for (const [file, text] of changes) {
    const changed = procedureCheckout();
    edit(changed, file, text);
    // oxlint-disable-next-line eslint/no-await-in-loop -- one checkout after another.
    expect(await digest(changed), `${file}: ${text}`).not.toBe(before);
  }
});

test('the values the plan shows and the ones its digest binds come from one reading of the variables', async () => {
  const checkout = procedureCheckout();
  const before = await digest(checkout, { from: 'clients' });
  // An edit that lands as soon as the variables have been read once.
  const { open } = fs;
  let reads = 0;
  const opened = vi.spyOn(fs, 'open').mockImplementation(async (path, ...rest) => {
    if (path === join(checkout, 'layers/base/variables.yaml')) {
      reads += 1;
      if (reads === 2) {
        edit(checkout, 'layers/base/variables.yaml', 'port: 9999\n');
      }
    }
    return open(path, ...rest);
  });
  onTestFinished(() => opened.mockRestore());
  const planned = await plan(checkout, { from: 'clients' });
  expect(planned.stages[0]?.nodes[0]?.steps[0]?.inputs).toMatchObject({ PORT: '8080' });
  expect(planned.digest).toBe(before);
  expect(reads).toBe(1);
});

test('the digest does not bind the rest of the configuration, or what the Hub observes of a Node', async () => {
  const checkout = procedureCheckout();
  const before = await digest(checkout);
  edit(checkout, 'layers/base/scripts.yaml', 'other: {check: x, apply: y}\n');
  edit(checkout, 'layers/base/variables.yaml', 'port: 8080\nunused: 1\n');
  edit(checkout, 'fleet/hosts/node-c.yaml', 'name: node-c\nos: debian\n');
  edit(checkout, 'fleet/procedures/backup.yaml', 'nonsense: true\n');
  expect(await digest(checkout)).toBe(before);
  const node = readyNode(database, nodeA);
  node.answerSudo({ fullPasswordlessSudo: 'allowed' });
  expect(await digest(checkout)).toBe(before);
  sshRoutes(database).record(nodeA, { account: 'user', address: '192.0.2.10', port: 22 }, at(1));
  sshRoutes(database).recordManagedAccount(nodeA, 'user');
  expect(await digest(checkout)).toBe(before);
});

test('with a stage to start from, the digest does not bind the stages before it', async () => {
  const checkout = procedureCheckout();
  const before = await digest(checkout, { from: 'clients' });
  edit(checkout, 'fleet/procedures/update.yaml', updateProcedure.replace('touch', 'touch -c'));
  expect(await digest(checkout, { from: 'clients' })).toBe(before);
  edit(
    checkout,
    'fleet/procedures/update.yaml',
    updateProcedure.replace('apply: install', 'apply: x'),
  );
  expect(await digest(checkout, { from: 'clients' })).not.toBe(before);
});

const digestWith = async (down: string) =>
  digest(oneStage(`{name: go, inputs: {VERSION: "\${version}"}, apply: go${down}}`));

test('the digest binds the down of each step', async () => {
  const without = await digestWith('');
  const first = await digestWith(', down: undo');
  expect(first).not.toBe(without);
  expect(await digestWith(', down: undo')).toBe(first);
  expect(await digestWith(', down: undo again')).not.toBe(first);
});

const route = '{name: route, changesNetwork: true, apply: route}';

test('a step that changes the network is marked with the checks that follow it', async () => {
  readyNode(database, nodeA);
  const planned = await plan(oneStage(route));
  expect(planned.stages[0]?.nodes[0]?.steps).toMatchObject([{ action: true, network: 'agent' }]);
  expect(describeProcedurePlan(planned).join('\n')).toMatch(
    /changes the network.*fresh Agent connection and a successful Hub call/u,
  );
  const routes = sshRoutes(database);
  routes.record(nodeA, { account: 'user', address: '192.0.2.10', port: 22 }, at(1));
  await expect(plan(oneStage(route))).rejects.toThrow(/node-a.*managed account.*adopt it again/u);
  routes.recordManagedAccount(nodeA, 'user');
  const adopted = await plan(oneStage(route));
  expect(adopted.stages[0]?.nodes[0]?.steps).toMatchObject([{ network: 'adoption' }]);
  expect(describeProcedurePlan(adopted).join('\n')).toContain('a fresh SSH login');
});

test('a network change on a Node whose check needs the operator’s identity file is refused', async () => {
  readyNode(database, nodeA);
  const { ssh } = await accessFixture();
  recordAccessRoute(database, nodeA, ssh);
  await expect(plan(oneStage(route))).rejects.toThrow(
    /step route.*node-a.*identity file.*handspike-hub node apply/u,
  );
  expect((await plan(oneStage('{name: go, apply: x}'))).stages).toHaveLength(1);
});

test('an elevated step warns unless the Node’s rules are known to allow it without a password', async () => {
  const command = { args: ['--all'], command: '/usr/local/sbin/refresh' };
  const listed = `passwordlessSudo: [{command: ${command.command}, args: [--all]}]`;
  const checkout = oneStage(
    [
      '{name: plain, apply: x}',
      '{name: root, elevation: root, apply: x}',
      `{name: listed, elevation: sudo, ${listed}, apply: x}`,
      `{name: both, elevation: root, ${listed}, apply: x}`,
    ].join(','),
  );
  const node = readyNode(database, nodeA);
  const warned = async () => {
    const { warnings } = await plan(checkout);
    return ['plain', 'root', 'listed', 'both'].filter((name) =>
      warnings.some((warning) => warning.includes(`step ${name} `)),
    );
  };
  expect(await warned()).toEqual(['root', 'listed', 'both']);
  node.answerSudo({ fullPasswordlessSudo: 'password-required' }, 1);
  expect((await plan(checkout)).warnings.join('\n')).toContain('password-required');
  node.answerSudo(
    {
      fullPasswordlessSudo: 'denied',
      passwordlessSudo: { [permissionKey(command)]: 'allowed' },
    },
    2,
  );
  expect(await warned()).toEqual(['root', 'both']);
  node.answerSudo({ fullPasswordlessSudo: 'allowed' }, 3);
  expect(await warned()).toEqual(['listed', 'both']);
  node.answerSudo(
    {
      fullPasswordlessSudo: 'allowed',
      passwordlessSudo: { [permissionKey(command)]: 'allowed' },
    },
    4,
  );
  expect(await warned()).toEqual([]);
});

test('a Node that the start would refuse is a warning', async () => {
  readyNode(database, nodeA, { formulas: [{ name: 'scripts.step', version: 2 }] });
  const { warnings } = await plan(procedureCheckout());
  expect(warnings).toEqual([
    expect.stringMatching(/^node-a.*cannot run a procedure's steps.*node update node-a/u),
    expect.stringMatching(/^node-b.*not Ready/u),
  ]);
  failedNetworkChange(database, nodeA, at(2));
  expect((await plan(procedureCheckout())).warnings.join('\n')).toMatch(
    /node-a.*network recovery hold/u,
  );
  // The stages before the one the run starts from are left alone.
  expect((await plan(procedureCheckout(), { from: 'clients' })).warnings).toHaveLength(1);
});

test('a sensitive input value is shown redacted wherever the plan shows it', async () => {
  const checkout = procedureCheckout({
    'fleet/procedures/update.yaml': `inputs: [api-token]
stages: [{name: only, on: {node: node-a}, steps: [{name: go, inputs: {A: "\${api-token}"}, apply: x}]}]`,
  });
  const planned = await plan(checkout, { inputs: { 'api-token': 'plain-words-9317' } });
  const shown = `${JSON.stringify(planned)}\n${describeProcedurePlan(planned).join('\n')}`;
  expect(shown).not.toContain('plain-words-9317');
  expect(planned.inputs['api-token']).toMatch(/^<redacted/u);
});

test('a fleet variable with a sensitive name is shown redacted, and the Node receives its true value', async () => {
  const checkout = procedureCheckout({
    'fleet/procedures/update.yaml': `stages: [{name: only, on: {node: node-a}, steps: [{name: go, inputs: {URL: "app:\${db-password}@db", PIN: "\${api-token}", PORT: "\${port}"}, apply: x}]}]`,
    'layers/base/variables.yaml': 'port: 8080\ndb-password: plain-words-9317\napi-token: 60417\n',
  });
  const planned = await plan(checkout, { inputs: {} });
  const shown = `${JSON.stringify(planned)}\n${describeProcedurePlan(planned).join('\n')}`;
  expect(shown).not.toContain('plain-words-9317');
  expect(planned.stages[0]?.nodes[0]?.steps[0]?.inputs).toEqual({
    PIN: expect.stringMatching(/^<redacted/u),
    PORT: '8080',
    URL: expect.stringMatching(/^app:<redacted [0-9a-f]+>@db$/u),
  });
  const composed = await composeProcedure(
    { checkout, database },
    {
      from: undefined,
      inputs: new Map(),
      procedure: 'update',
    },
  );
  expect(composed.digest).toBe(planned.digest);
  expect(composed.stages[0]?.nodes[0]?.steps[0]?.inputs).toEqual({
    PIN: '60417',
    PORT: '8080',
    URL: 'app:plain-words-9317@db',
  });
});

test('a line break in a value adds no line to the plan', async () => {
  const checkout = procedureCheckout({
    'layers/base/variables.yaml': 'port: "80\\n    run more once (user)"\n',
  });
  const planned = await plan(checkout, {
    inputs: { version: '1\n    run other once (user)' },
  });
  const lines = describeProcedurePlan(planned).flatMap((line) => line.split('\n'));
  expect(lines.filter((line) => /^ {4}run /u.test(line))).toEqual([
    expect.stringContaining('run migrate once'),
    expect.stringContaining('run install once'),
  ]);
  expect(lines).toContain(String.raw`      VERSION=1\u000a    run other once (user)`);
  // The JSON keeps the value as the Node receives it.
  expect(planned.stages[1]?.nodes[0]?.steps[0]?.inputs).toMatchObject({
    PORT: '80\n    run more once (user)',
  });
});

test('a stage with more steps than one run carries is refused', async () => {
  const steps = Array.from({ length: 513 }, (_, index) => `{name: s${String(index)}, apply: x}`);
  await expect(plan(oneStage(steps.join(',')))).rejects.toThrow(/stage only.*512/u);
});

test('the example of docs/procedures.md plans as the guide shows it', async () => {
  const guide = readFileSync(join(import.meta.dirname, '../../../../docs/procedures.md'), 'utf8');
  const block = (start: string) => guide.split(start)[1]!.split('```')[0]!;
  readyNode(database, nodeA);
  readyNode(database, nodeB);
  const planned = await planProcedure(
    {
      checkout: procedureCheckout({
        'fleet/hosts/node-b.yaml': 'name: node-b\nos: debian\ntags: [service-client]\n',
        'fleet/procedures/update-service.yaml': block('```yaml\n'),
        'layers/base/variables.yaml': 'backups: /srv/backups\n',
      }),
      database,
      version,
    },
    { from: undefined, inputs: new Map([['version', '2.4.0']]), procedure: 'update-service' },
  );
  // The plan does not say yet what a failed step does. Compare the whole block once it does.
  expect(`${describeProcedurePlan(planned).join('\n')}\n`).toBe(
    guideBlock('update-service: 3 stage(s)').replace('On failure: stop\n', ''),
  );
});
