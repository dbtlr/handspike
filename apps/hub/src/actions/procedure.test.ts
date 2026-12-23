import type { Database } from 'bun:sqlite';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { runPushSchema } from '@handspike/api/run.js';
import type { RunPush } from '@handspike/api/run.js';
import { failureAdvice } from '@handspike/engine/formulas/scripts.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { EX_CONFIG, EX_DATAERR, EX_TEMPFAIL, EX_UNAVAILABLE } from '@loomcli/core';
import { mockProcess } from '@loomcli/testing';
import { beforeEach, expect, onTestFinished, test } from 'vite-plus/test';

import Package from '../../package.json' with { type: 'json' };
import { hub } from '../application.js';
import { at } from '../apply/fixture.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { procedureStore } from '../database/procedures.js';
import { serveLocallyForTest } from '../local/fixture.js';
import { procedureCheckout, readyNode, updateProcedure } from '../procedures/fixture.js';
import { guideBlock } from '../rollouts/fixture.js';
import { scriptedCalls } from '../runs/scripted-calls.js';

// `handspike-hub procedure plan`, `run` and `status`: the real commands over the Hub's database and
// the serving Hub's local socket, with scripted Agents that carry out each push at once.

const nodeA = nodeIdentitySchema.parse('node-a');
const nodeB = nodeIdentitySchema.parse('node-b');

let path = '';
let database: Database;
let agents: Map<NodeIdentity, ReturnType<typeof readyNode>>;
/**
 * How each step ends, by its name, or by `down <name>` for its down; `completed` for one not named.
 * An `unended` one works and never ends.
 */
let endings: Record<string, 'failed' | 'interrupted' | 'unended'>;
let pushes = 0;
/** Whether each Agent only accepts a push, as one whose steps still work does. */
let working = false;

beforeEach(() => {
  path = join(makeScratchDirectory('hub-procedure'), 'hub.db');
  database = openDatabase(path);
  onTestFinished(() => database.close());
  endings = {};
  pushes = 0;
  working = false;
  let time = 0;
  const now = () => {
    time += 10;
    return at(time);
  };
  agents = new Map(
    [nodeA, nodeB].map((node) => [
      node,
      readyNode(database, node, { now, version: Package.version }),
    ]),
  );
});

const run = async (argv: string[]) => {
  const mock = mockProcess({ argv, env: { HANDSPIKE_HUB_DATABASE: path } });
  const code = await hub.run({ process: mock });
  return { code, mock, result: () => JSON.parse(mock.stdout.text), said: mock.stderr.text };
};

// Reports each operation of a push, and answers whether all of them ended.
function carryOut(agent: ReturnType<typeof readyNode>, { operations, run: pushed }: RunPush) {
  let failed = false;
  for (const { formula, id: operation } of operations) {
    const down = formula === 'procedures.down';
    const name = operation.split('.').at(-1)!;
    const end = endings[down ? `down ${name}` : name];
    const word = down ? 'down' : 'apply';
    const entry = (payload: Readonly<Record<string, string | true>>) => ({
      kind: 'operation' as const,
      payload: { operation, run: pushed, ...payload },
    });
    if (failed) {
      agent.report({ extra: [entry({ detail: 'not tried', status: 'skipped' })] });
      continue;
    }
    agent.report({ extra: [entry({ status: 'working' })] });
    if (end === 'unended') {
      return false;
    }
    failed = end !== undefined;
    const last = {
      completed: { applyStarted: true, detail: `${word} exited 0`, status: 'completed' },
      failed: {
        applyStarted: true,
        detail: `${word} exited 1. ${failureAdvice}`,
        status: 'failed',
      },
      interrupted: { detail: 'the Agent stopped', interrupted: true, status: 'failed' },
    } as const;
    agent.report({ extra: [entry(last[end ?? 'completed'])] });
  }
  return true;
}

// Each Agent accepts a push and reports the end of every step before it answers.
const calls = () =>
  scriptedCalls({
    answer: ({ body, node }) => {
      pushes += 1;
      const push = runPushSchema.parse(body);
      const agent = agents.get(node)!;
      const operations = push.operations.map(({ id }) => id);
      const { answer } = agent.report({
        extra: [{ kind: 'run', payload: { event: 'accepted', operations, run: push.run } }],
      });
      if (!working && carryOut(agent, push)) {
        agent.report({ extra: [{ kind: 'run', payload: { event: 'ended', run: push.run } }] });
      }
      const last = 'last' in answer ? answer.last : undefined;
      return {
        body: { entry: { ...last, log: agent.log }, outcome: 'accepted', run: push.run },
        kind: 'answer',
        status: 202,
      };
    },
    version: Package.version,
  });

const serving = (checkout: string) => serveLocallyForTest(path, { calls: calls(), checkout });

const planned = async (checkout: string, ...more: string[]): Promise<string> =>
  (
    await run([
      'procedure',
      'plan',
      'update',
      '--with',
      'version=2.4.0',
      '--fleet',
      checkout,
      ...more,
    ])
  ).result().digest;

test('plan shows the stages and ends with the digest, and records and sends nothing', async () => {
  const checkout = procedureCheckout();
  const { code, result, said } = await run([
    'procedure',
    'plan',
    'update',
    '--with',
    'version=2.4.0',
    '--fleet',
    checkout,
  ]);
  expect(code).toBe(0);
  expect(said).toMatch(/version=2\.4\.0[^]*Stage server[^]*node-a[^]*Stage clients[^]*node-b/u);
  expect(said.trimEnd().split('\n').at(-1)).toContain(result().digest);
  expect(result()).toMatchObject({
    from: 'server',
    inputs: { version: '2.4.0' },
    procedure: 'update',
  });
  expect(procedureStore(database).list()).toEqual([]);
  expect(pushes).toBe(0);
});

test('--on-failure chooses for the plan and the run alike, and the run records it', async () => {
  const checkout = procedureCheckout();
  serving(checkout);
  const digest = await planned(checkout, '--on-failure', 'rollback');
  const start = ['procedure', 'run', 'update', '--with', 'version=2.4.0', '--digest', digest];
  expect((await run(start)).result()).toMatchObject({ outcome: 'plan-changed' });
  expect((await run([...start, '--on-failure', 'rollback'])).code).toBe(0);
  expect(procedureStore(database).latest('update')).toMatchObject({
    onFailure: 'rollback',
    onFailureGiven: true,
  });
  expect((await run([...start, '--on-failure', 'other'])).code).not.toBe(0);
});

test('a value splits on the first =, may be empty, and may not be given twice', async () => {
  const checkout = procedureCheckout();
  const plan = async (...values: string[]) =>
    run([
      'procedure',
      'plan',
      'update',
      '--fleet',
      checkout,
      ...values.flatMap((each) => ['--with', each]),
    ]);
  expect((await plan('version=a=b=c')).result().inputs).toEqual({ version: 'a=b=c' });
  expect((await plan('version=')).result().inputs).toEqual({ version: '' });
  const twice = await plan('version=1', 'version=2');
  expect(twice.code).toBe(2);
  expect(twice.said).toMatch(/version.*more than once/u);
  const bare = await plan('version');
  expect(bare.code).not.toBe(0);
  expect(bare.said).toContain('name=value');
});

test('a refusal of the plan exits with its reason', async () => {
  const checkout = procedureCheckout();
  const missing = await run(['procedure', 'plan', 'update', '--fleet', checkout]);
  expect(missing.code).toBe(EX_DATAERR);
  expect(missing.said).toContain('its input version has no value');
  const unknown = await run(['procedure', 'plan', 'nothing', '--fleet', checkout]);
  expect(unknown.said).toContain('Known procedures: update');
});

test('run starts the approved plan, prints each stage as it ends, and exits 0 when it completes', async () => {
  const checkout = procedureCheckout();
  serving(checkout);
  const digest = await planned(checkout);
  const { code, result, said } = await run([
    'procedure',
    'run',
    'update',
    '--with',
    'version=2.4.0',
    '--digest',
    digest,
  ]);
  expect(said).toMatch(/Stage server: completed[^]*Stage clients: completed/u);
  expect(code).toBe(0);
  expect(result()).toMatchObject({
    outcome: 'completed',
    run: {
      inputs: { version: '2.4.0' },
      stages: [
        {
          name: 'server',
          nodes: [
            {
              node: 'node-a',
              outcome: 'completed',
              steps: [
                { action: false, detail: 'apply exited 0', name: 'install', status: 'completed' },
                { action: true, name: 'migrate', status: 'completed' },
              ],
            },
          ],
          state: 'completed',
        },
        { state: 'completed' },
      ],
      state: 'completed',
    },
  });
  expect(pushes).toBe(2);
});

test('run fails when the procedure stops, says why, and --from finishes it', async () => {
  const checkout = procedureCheckout();
  serving(checkout);
  endings = { migrate: 'failed' };
  const digest = await planned(checkout);
  const argv = ['procedure', 'run', 'update', '--with', 'version=2.4.0'];
  const stopped = await run([...argv, '--digest', digest]);
  expect(stopped.code).toBe(EX_DATAERR);
  expect(stopped.said).toMatch(/action migrate failed on node-a: apply exited 1/u);
  expect(stopped.result()).toMatchObject({
    outcome: 'stopped',
    run: {
      stages: [
        { nodes: [{ outcome: 'failed' }], state: 'stopped' },
        { nodes: [{ outcome: 'not-started', steps: [{ status: 'pending' }] }], state: 'pending' },
      ],
    },
  });
  // The digest binds the stage to start from, so the earlier approval does not cover this run.
  const reused = await run([...argv, '--from', 'clients', '--digest', digest]);
  expect(reused.code).toBe(EX_TEMPFAIL);
  expect(reused.said).toMatch(/not the plan you reviewed.*procedure plan update/u);
  const from = await planned(checkout, '--from', 'clients');
  const finished = await run([...argv, '--from', 'clients', '--digest', from]);
  expect(finished.code).toBe(0);
  expect(finished.result().run).toMatchObject({ from: 'clients', stages: [{ name: 'clients' }] });
});

test('an interrupted run stops the following only, and the procedure goes on', async () => {
  const checkout = procedureCheckout();
  serving(checkout);
  working = true;
  const digest = await planned(checkout);
  const mock = mockProcess({
    argv: ['procedure', 'run', 'update', '--with', 'version=2.4.0', '--digest', digest],
    env: { HANDSPIKE_HUB_DATABASE: path },
  });
  const ran = hub.run({ process: mock });
  await expect.poll(() => mock.stderr.text).toContain('Started update');
  mock.signals.raise('SIGTERM');
  // Loom ends a run its signal stopped with the signal's exit code.
  expect(await ran).toBe(143);
  expect(mock.stderr.text).toContain('Stopped following update; it goes on.');
  expect(JSON.parse(mock.stdout.text).outcome).toBe('running');
  expect(procedureStore(database).latest('update')?.state).toBe('running');
});

test('run needs a digest, and refuses to start when a Node fails a check', async () => {
  const checkout = procedureCheckout();
  serving(checkout);
  const argv = ['procedure', 'run', 'update', '--with', 'version=2.4.0'];
  expect((await run(argv)).said).toContain('--digest');
  const digest = await planned(checkout);
  agents.get(nodeB)!.disconnect();
  const refused = await run([...argv, '--digest', digest]);
  expect(refused.code).toBe(EX_TEMPFAIL);
  expect(refused.said).toMatch(/did not start.*node-b is not Ready/u);
  expect(refused.result()).toMatchObject({
    outcome: 'refused',
    problems: [expect.stringContaining('node-b is not Ready')],
  });
  expect(pushes).toBe(0);
});

test('run exits with the plan’s own refusal when the folder no longer reads', async () => {
  const checkout = procedureCheckout();
  serving(checkout);
  const digest = await planned(checkout);
  writeFileSync(join(checkout, 'fleet/procedures/update.yaml'), 'stages: 1\n');
  const { code, said } = await run([
    'procedure',
    'run',
    'update',
    '--with',
    'version=2.4.0',
    '--digest',
    digest,
  ]);
  expect(code).toBe(EX_DATAERR);
  expect(said).toContain('fleet/procedures/update.yaml is invalid');
});

test('run needs a serving Hub', async () => {
  const { code, said } = await run([
    'procedure',
    'run',
    'update',
    '--with',
    'version=1',
    '--digest',
    'd'.repeat(64),
  ]);
  expect(code).toBe(EX_UNAVAILABLE);
  expect(said).toContain('No Hub serves the database');
});

test('status lists each procedure that has run, and shows the latest run of one, without a serving Hub', async () => {
  const none = await run(['procedure', 'status']);
  expect(none.code).toBe(0);
  expect(none.result()).toEqual([]);
  expect(none.said).toContain('No procedure has run');
  const checkout = procedureCheckout();
  const local = serving(checkout);
  const digest = await planned(checkout);
  await run(['procedure', 'run', 'update', '--with', 'version=2.4.0', '--digest', digest]);
  await local.stop();
  const all = await run(['procedure', 'status']);
  expect(all.result()).toEqual([
    {
      endedAt: expect.any(String),
      procedure: 'update',
      startedAt: expect.any(String),
      state: 'completed',
    },
  ]);
  expect(all.said).toContain('update: completed');
  const one = await run(['procedure', 'status', 'update']);
  expect(one.code).toBe(0);
  expect(one.result()).toMatchObject({ inputs: { version: '2.4.0' }, procedure: 'update' });
  expect(one.said).toMatch(
    /version=2\.4\.0[^]*Stage server: completed[^]*node-a: completed[^]*migrate \(action\): completed/u,
  );
  const unknown = await run(['procedure', 'status', 'backup']);
  expect(unknown.code).toBe(EX_DATAERR);
  expect(unknown.said).toContain('backup has not run');
});

test('a sensitive input value appears in no output and no record', async () => {
  const secret = 'plain-words-9317';
  const checkout = procedureCheckout({
    'fleet/procedures/update.yaml': updateProcedure
      .replace('inputs: [version]', 'inputs: [api-token]')
      .replaceAll(`\${version}`, `\${api-token}`),
  });
  serving(checkout);
  const plan = await run([
    'procedure',
    'plan',
    'update',
    '--with',
    `api-token=${secret}`,
    '--fleet',
    checkout,
  ]);
  const ran = await run([
    'procedure',
    'run',
    'update',
    '--with',
    `api-token=${secret}`,
    '--digest',
    plan.result().digest,
  ]);
  expect(ran.code).toBe(0);
  const status = await run(['procedure', 'status', 'update']);
  for (const { mock } of [plan, ran, status]) {
    expect(mock.stdout.text + mock.stderr.text).not.toContain(secret);
  }
  expect(status.result().inputs['api-token']).toMatch(/^<redacted/u);
});

/** What a command said, without the mark and the indent that Loom gives each message. */
const plain = (said: string) => said.replaceAll(/^(?:ℹ | {2})/gmu, '').trimEnd();

/** The fleet of the guide's example of a rollback. */
const serviceCheckout = () =>
  procedureCheckout({
    'fleet/procedures/update-service.yaml': guideBlock(
      '# fleet/procedures/update-service.yaml\ninputs: [version, previous]',
    ),
    'layers/base/variables.yaml': 'backups: /srv/backups\n',
  });
const serviceInputs = ['--with', 'version=2.4.0', '--with', 'previous=2.3.1'];

/** Runs `update-service` from `checkout`, and gives what it says after its last completed stage. */
async function runService(checkout: string) {
  serving(checkout);
  const plan = await run([
    'procedure',
    'plan',
    'update-service',
    ...serviceInputs,
    '--fleet',
    checkout,
  ]);
  const { digest } = plan.result();
  const ran = await run([
    'procedure',
    'run',
    'update-service',
    ...serviceInputs,
    '--digest',
    digest,
  ]);
  const said = plain(ran.said);
  return { ...ran, after: said.slice(said.indexOf('Stage server: stopped')) };
}
const listed = async () => plain((await run(['procedure', 'status'])).said);
const shownRollback = async () => {
  const { result, said } = await run(['procedure', 'status', 'update-service']);
  const text = plain(said);
  return { result, said: text.slice(text.search(/^Roll(?:ed|ing|back)/mu)) };
};

test('run follows the rollback of a failed step and prints it as the guide does, and exits 65', async () => {
  endings = { migrate: 'failed' };
  const { after, code, result } = await runService(serviceCheckout());
  expect(code).toBe(EX_DATAERR);
  expect(after).toContain(guideBlock('Stage server: stopped').split('\n').slice(0, -2).join('\n'));
  expect(after.split('\n').at(-1)).toContain('update-service stopped and was rolled back.');
  expect(result()).toMatchObject({
    outcome: 'stopped',
    run: {
      rollback: {
        stages: [
          {
            name: 'server',
            nodes: [
              {
                downs: [
                  { action: true, name: 'migrate', status: 'rolled-back' },
                  { action: false, name: 'install', status: 'rolled-back' },
                ],
                outcome: 'completed',
              },
            ],
            state: 'completed',
          },
          {
            name: 'backup',
            nodes: [{ downs: [{ name: 'snapshot', status: 'left-in-place' }] }],
            state: 'left-in-place',
          },
        ],
        state: 'completed',
      },
      state: 'stopped',
    },
  });
  expect(await listed()).toMatch(/^update-service: rolled back, started \S+, ended \S+\.$/u);
  const status = await shownRollback();
  expect(status.said.split('\n').slice(1)).toEqual([
    'Stage server: rolled back',
    '  node-a: rolled back',
    '    migrate (action): rolled back, down exited 0',
    '    install: rolled back, down exited 0',
    'Stage backup: left in place',
    '  node-a: left in place',
    '    snapshot (action): left in place, it declares no down',
  ]);
  expect(status.said).toMatch(/^Rolled back, started \S+, ended \S+\.\n/u);
  expect(status.result()).toMatchObject({ rollback: { state: 'completed' }, state: 'stopped' });
});

test('run says why a rollback stopped, and names what is still in place', async () => {
  endings = { 'down migrate': 'failed', migrate: 'failed' };
  const { after, code } = await runService(serviceCheckout());
  expect(code).toBe(EX_DATAERR);
  const rolled = [
    'Stage server: stopped',
    '  node-a: did not complete',
    `    migrate (action): down failed, down exited 1. ${failureAdvice}`,
    '    install: skipped, not tried',
    'Stage backup: left in place',
    '  node-a: left in place',
    '    snapshot (action): left in place, it declares no down',
  ];
  const reason = `Stage server was not rolled back: the down of migrate failed on node-a: down exited 1. ${failureAdvice}`;
  expect(after).toContain(['Rolling back.', ...rolled].join('\n'));
  expect(after.split('\n').at(-1)).toContain(
    `update-service stopped, and its rollback stopped. ${reason}`,
  );
  expect(await listed()).toMatch(/^update-service: rollback stopped, started /u);
  const status = await shownRollback();
  expect(status.said).toMatch(/^Rollback stopped, started \S+, ended \S+\.\n/u);
  expect(status.said.split('\n').slice(1)).toEqual([...rolled, `The rollback stopped: ${reason}`]);
});

test('status shows a down that an Agent’s restart interrupted', async () => {
  endings = { 'down migrate': 'interrupted', migrate: 'failed' };
  await runService(serviceCheckout());
  expect((await shownRollback()).said).toContain(
    '    migrate (action): interrupted, the Agent stopped\n    install: skipped',
  );
});

test('interrupting run during a rollback stops the following only, and status shows it going', async () => {
  endings = { 'down install': 'unended', migrate: 'failed' };
  const checkout = serviceCheckout();
  serving(checkout);
  const plan = ['procedure', 'plan', 'update-service', ...serviceInputs, '--fleet', checkout];
  const { digest } = (await run(plan)).result();
  const mock = mockProcess({
    argv: ['procedure', 'run', 'update-service', ...serviceInputs, '--digest', digest],
    env: { HANDSPIKE_HUB_DATABASE: path },
  });
  const ran = hub.run({ process: mock });
  await expect.poll(() => mock.stderr.text, { timeout: 4000 }).toContain('Rolling back.');
  mock.signals.raise('SIGTERM');
  expect(await ran).toBe(143);
  expect(mock.stderr.text).toContain('Stopped following update-service; its rollback goes on.');
  expect(JSON.parse(mock.stdout.text).outcome).toBe('running');
  await expect
    .poll(async () => (await shownRollback()).said)
    .toMatch(
      /^Rolling back, started \S+\.\nStage server: rolling back\n {2}node-a: rolling back\n {4}migrate \(action\): rolled back, down exited 0\n {4}install: working/u,
    );
  expect(await listed()).toMatch(/^update-service: rolling back, started \S+\.$/u);
});

test('a run since the rollback is the latest thing the procedure did', async () => {
  endings = { migrate: 'failed' };
  const checkout = serviceCheckout();
  await runService(checkout);
  endings = {};
  const { digest } = (
    await run(['procedure', 'plan', 'update-service', ...serviceInputs, '--fleet', checkout])
  ).result();
  const again = ['procedure', 'run', 'update-service', ...serviceInputs, '--digest', digest];
  expect((await run(again)).code).toBe(0);
  expect(await listed()).toMatch(/^update-service: completed/u);
  expect((await run(['procedure', 'status', 'update-service'])).result().rollback).toBeUndefined();
});

/** Runs `update-service` until its step `migrate` stops it, with nothing rolled back. */
async function interruptedService() {
  const checkout = serviceCheckout();
  endings = { migrate: 'interrupted' };
  await runService(checkout);
  endings = {};
  return checkout;
}
const planBack = async (checkout: string) =>
  run(['procedure', 'plan', 'update-service', '--rollback', '--fleet', checkout]);
const rollBack = async (digest: string) =>
  run(['procedure', 'rollback', 'update-service', '--digest', digest]);

/** A rollback's plan without its time and digest, which differ each time. */
const fixed = (text: string) =>
  text
    .replace(/stopped \S+Z\./u, 'stopped <time>.')
    .replace(/Digest: [0-9a-f]+/u, 'Digest: <digest>')
    .trimEnd();

test('plan --rollback prints the plan as the guide does', async () => {
  const { code, result, said } = await planBack(await interruptedService());
  expect(code).toBe(0);
  expect(fixed(plain(said))).toBe(fixed(guideBlock('update-service: rollback of the attempt')));
  expect(said).toContain(`Digest: ${String(result().digest)}`);
  expect(result()).toMatchObject({
    inputs: { previous: '2.3.1', version: '2.4.0' },
    latestRun: { state: 'stopped' },
    procedure: 'update-service',
  });
  expect(procedureStore(database).latestRollback('update-service')).toBeUndefined();
});

test.each([
  ['--with', 'version=2.4.0'],
  ['--from', 'server'],
  ['--on-failure', 'stop'],
])('plan --rollback takes no %s', async (option, value) => {
  const argv = ['procedure', 'plan', 'update', '--rollback', option, value];
  const { code, said } = await run([...argv, '--fleet', procedureCheckout()]);
  const unknown = await run(['procedure', 'plan', 'update', '--no-such-option']);
  expect(code).toBe(unknown.code);
  expect(said).toContain(`--rollback takes no ${option}`);
});

test('rollback starts the approved plan, prints each stage as it ends, and exits 0', async () => {
  const checkout = await interruptedService();
  const { digest } = (await planBack(checkout)).result();
  const { code, result, said } = await rollBack(digest);
  expect(code).toBe(0);
  expect(plain(said).split('\n')).toEqual([
    'Started the rollback of update-service.',
    'Stage server: rolled back',
    '  node-a: rolled back',
    '    migrate (action): rolled back, down exited 0',
    '    install: rolled back, down exited 0',
    'Stage backup: left in place',
    '  node-a: left in place',
    '    snapshot (action): left in place, it declares no down',
    'update-service was rolled back.',
  ]);
  expect(result()).toMatchObject({
    outcome: 'completed',
    procedure: 'update-service',
    rollback: { digest, state: 'completed' },
  });
  expect(await listed()).toMatch(/^update-service: rolled back, /u);
  const again = await planBack(checkout);
  expect(again.code).toBe(EX_DATAERR);
  expect(again.said).toContain('was rolled back already');
});

test('rollback exits 65 when it stops, and finishes under a new plan', async () => {
  const checkout = await interruptedService();
  endings = { 'down install': 'failed' };
  const { digest } = (await planBack(checkout)).result();
  const failed = await rollBack(digest);
  expect(failed.code).toBe(EX_DATAERR);
  expect(plain(failed.said)).toContain(
    'The rollback of update-service stopped. Stage server was not rolled back: the down of install failed on node-a',
  );
  expect(failed.result()).toMatchObject({ outcome: 'stopped' });
  endings = {};
  const next = (await planBack(checkout)).result();
  expect(next.stages[0].nodes[0].downs.map(({ name }: { name: string }) => name)).toEqual([
    'install',
  ]);
  expect((await rollBack(next.digest)).code).toBe(0);
});

test('rollback exits 75 when nothing started, and 65 when there is nothing it can run', async () => {
  const checkout = await interruptedService();
  const { digest } = (await planBack(checkout)).result();
  const before = pushes;
  const changed = await rollBack('d'.repeat(64));
  expect(changed.code).toBe(EX_TEMPFAIL);
  expect(changed.said).toMatch(/did not start: the digest is not the plan.*--rollback/su);
  expect(changed.result()).toEqual({ outcome: 'plan-changed', procedure: 'update-service' });
  agents.get(nodeA)!.disconnect();
  const refused = await rollBack(digest);
  expect(refused.code).toBe(EX_TEMPFAIL);
  expect(refused.result()).toMatchObject({
    outcome: 'refused',
    problems: [expect.stringContaining('node-a is not Ready')],
  });
  const never = await run(['procedure', 'rollback', 'update', '--digest', digest]);
  expect(never.code).toBe(EX_DATAERR);
  expect(never.said).toContain('update has not run on this Hub');
  expect(pushes).toBe(before);
});

test('rollback needs a digest and a serving Hub with a Fleet configuration', async () => {
  expect((await run(['procedure', 'rollback', 'update'])).said).toContain('--digest');
  expect((await rollBack('d'.repeat(64))).code).toBe(EX_UNAVAILABLE);
  serveLocallyForTest(path, { calls: calls() });
  expect((await rollBack('d'.repeat(64))).code).toBe(EX_CONFIG);
});

test('interrupting rollback stops the following only', async () => {
  const checkout = await interruptedService();
  endings = { 'down install': 'unended' };
  const { digest } = (await planBack(checkout)).result();
  const mock = mockProcess({
    argv: ['procedure', 'rollback', 'update-service', '--digest', digest],
    env: { HANDSPIKE_HUB_DATABASE: path },
  });
  const ran = hub.run({ process: mock });
  await expect.poll(() => mock.stderr.text).toContain('Started the rollback');
  mock.signals.raise('SIGINT');
  expect(await ran).toBe(130);
  expect(mock.stderr.text).toContain(
    'Stopped following the rollback of update-service; it goes on.',
  );
  expect(JSON.parse(mock.stdout.text).outcome).toBe('running');
  expect(procedureStore(database).latestRollback('update-service')?.state).toBe('running');
});

test('--machine is asked for once a Node was paired again, and goes to the plan and the start alike', async () => {
  const checkout = await interruptedService();
  pairForTest(database, nodeA, at(0));
  const asked = await planBack(checkout);
  expect(asked.said).toContain('--machine node-a=same or --machine node-a=new');
  const plan = ['procedure', 'plan', 'update-service', '--rollback', '--fleet', checkout];
  const same = await run([...plan, '--machine', 'node-a=same']);
  expect(same.code).toBe(0);
  expect(same.said).toContain('node-a: still the same machine');
  for (const [given, message] of [
    [['--machine', 'node-a=other'], 'Give each machine as node=same or node=new.'],
    [
      ['--machine', 'node-a=same', '--machine', 'node-a=new'],
      '--machine gives node-a more than once',
    ],
  ] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one command after another.
    const refused = await run([...plan, ...given]);
    expect(refused.code).toBe(2);
    expect(refused.said).toContain(message);
  }

  const start = ['procedure', 'rollback', 'update-service', '--digest', same.result().digest];
  const without = await run(start);
  expect(without.code).toBe(EX_TEMPFAIL);
  expect(without.said).toContain('or --machine differs');
  expect((await run([...start, '--machine', 'node-a=same'])).code).toBe(0);
});
