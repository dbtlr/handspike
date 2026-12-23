import type { Database } from 'bun:sqlite';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Exchange } from '@handspike/api/connection.js';
import { authorizationHeader } from '@handspike/api/credential.js';
import { newAttemptIdentity, newRunIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import { applyPath, hubRunPath, planPath, statePath } from '@handspike/api/paths.js';
import {
  applyAnswerSchema,
  planAnswerSchema,
  runRecordSchema,
  stateAnswerSchema,
} from '@handspike/api/requests.js';
import { formatParty, versionHeader } from '@handspike/api/version.js';
import { backUpDatabase, scanFolder, textsHolding } from '@handspike/testing/leaks.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { applyFinisher } from '../apply/finisher.js';
import { at, nodeACheckout, nodeReporter, writeCheckout } from '../apply/fixture.js';
import { behindStore } from '../database/behind.js';
import { authenticateWith, nodeCredentials } from '../database/credentials.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import type { TestPairing } from '../database/pairing-fixture.js';
import { runStore } from '../database/runs.js';
import { updateStore } from '../database/updates.js';
import { hubApp } from '../http/app.js';
import { runPusher } from '../runs/push.js';
import { scriptedCalls } from '../runs/scripted-calls.js';
import { notDeclaredDetail, planningFailedDetail, requestHandlers } from './requests.js';
import type { RequestSettings } from './requests.js';

// The CLI's requests through the Hub's HTTP application, over a real database, a
// Fleet configuration checkout, and a pusher whose Agent accepts every push.

const version = '0.4.0';
const nodeA = nodeIdentitySchema.parse('node-a');
const nodeB = nodeIdentitySchema.parse('node-b');
const now = () => at(10);

let database: Database;
let folder = '';
let credentials: TestPairing;
let others: TestPairing;
let pushes = 0;
// Holds the stand-in Agent's answer to each push until it resolves, when set.
let agentAnswers: Promise<void> | undefined;
let withdrawals = 0;
// Holds the stand-in Agent's answer to each withdrawal until it resolves, when set.
let withdrawalAnswers: Promise<void> | undefined;
let warnings: string[] = [];
let reporter: ReturnType<typeof nodeReporter>;
// Whether the stand-in Agent's status confirms sudo, as a current Agent's does.
let agentSudo = false;
// The sudo password each push the stand-in Agent received carried, or undefined for none.
let pushedPasswords: (string | undefined)[] = [];
// Replaces the stand-in Agent's answer to the next push, when set: a dropped connection, say.
let pushAnswer: (() => Promise<Exchange>) | undefined;

beforeEach(() => {
  folder = makeScratchDirectory('hub-requests');
  database = openDatabase(join(folder, 'hub.db'));
  credentials = pairForTest(database, nodeA, at(0));
  others = pairForTest(database, nodeB, at(0));
  reporter = nodeReporter(database, nodeA);
  reporter.report({ version });
  pushes = 0;
  agentAnswers = undefined;
  withdrawals = 0;
  withdrawalAnswers = undefined;
  warnings = [];
  agentSudo = false;
  pushedPasswords = [];
  pushAnswer = undefined;
});

afterEach(() => {
  database.close();
});

// node-a's checkout, owning `.zshrc`, and declaring `grants` for node-a.
const checkoutWith = (grants: string[], text = 'export A=1\n'): string =>
  writeCheckout({
    'fleet/hosts/node-a.yaml': `name: node-a\nos: debian\ngrants: [${grants.join(', ')}]\n`,
    'fleet/hosts/node-b.yaml': 'name: node-b\nos: debian\n',
    'layers/base/files/.zshrc': text,
  });

const pusherFor = () =>
  runPusher({
    calls: scriptedCalls({
      answer: async ({ body, name }): Promise<Exchange> => {
        if (name === 'withdraw') {
          withdrawals += 1;
          await withdrawalAnswers;
          const { run } = body as { run: string };
          return {
            body: {
              entry: { digest: 'd'.repeat(64), log: reporter.log, sequence: 999 },
              outcome: 'withdrawn',
              run,
            },
            kind: 'answer',
            status: 200,
          };
        }
        if (name === 'status') {
          return {
            body: agentSudo
              ? {
                  instance: '0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d',
                  node: 'node-a',
                  program: 'agent',
                  sudo: true,
                  version,
                }
              : {},
            kind: 'answer',
            status: 200,
          };
        }
        pushes += 1;
        const push = body as { run: string; sudoPassword?: string };
        pushedPasswords.push(push.sudoPassword);
        const answer = pushAnswer;
        pushAnswer = undefined;
        if (answer !== undefined) {
          return answer();
        }
        await agentAnswers;
        return {
          body: {
            entry: { digest: 'c'.repeat(64), log: reporter.log, sequence: 1000 },
            outcome: 'accepted',
            run: push.run,
          },
          kind: 'answer',
          status: 202,
        };
      },
      version,
    }),
    database,
    now,
    version,
  });

const handlersFor = (checkout: string | undefined, settings: Partial<RequestSettings> = {}) =>
  requestHandlers({
    checkout,
    database,
    now,
    pushLocks: join(folder, 'push'),
    pusher: pusherFor(),
    warn: (message) => {
      warnings.push(message);
    },
    ...settings,
  });

const appFor = (checkout: string | undefined, settings: Partial<RequestSettings> = {}) =>
  hubApp({
    authenticate: authenticateWith(nodeCredentials(database)),
    readiness: () => undefined,
    recordReport: () => {
      throw new Error('No report is sent in these tests.');
    },
    requests: handlersFor(checkout, settings),
    version,
  });

type Send = {
  readonly credential?: string;
  readonly party?: string;
  readonly body?: unknown;
};

const send = (
  app: ReturnType<typeof appFor>,
  method: 'GET' | 'POST',
  path: string,
  {
    body,
    credential = credentials.cliCredential,
    party = formatParty({ program: 'cli', version }),
  }: Send = {},
) =>
  app.request(path, {
    headers: { Authorization: authorizationHeader(credential), [versionHeader]: party },
    method,
    ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
  });

// The status and the body text of a request's answer.
const answered = async (...args: Parameters<typeof send>) => {
  const response = await send(...args);
  return { body: await response.text(), status: response.status };
};

test('plan needs no grant, and answers the plan with its digest and no operation inputs', async () => {
  const response = await send(
    appFor(checkoutWith([], 'export SECRET_MARKER=1\n')),
    'POST',
    planPath,
  );
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text).not.toContain('SECRET_MARKER');
  const answer = planAnswerSchema.parse(JSON.parse(text));
  expect(answer.outcome).toBe('planned');
  if (answer.outcome === 'planned') {
    expect(answer.digest).toMatch(/^[0-9a-f]{64}$/u);
    expect(answer.plan.run.map(({ operation }) => operation.formula)).toEqual(['files.file']);
    expect(JSON.parse(text).plan.run[0].operation).not.toHaveProperty('inputs');
  }
  expect(pushes).toBe(0);
});

test('a plan the Hub refuses to make is an answer, not an error', async () => {
  const answer = planAnswerSchema.parse(
    await (
      await send(appFor(checkoutWith([])), 'POST', planPath, { credential: others.cliCredential })
    ).json(),
  );
  expect(answer).toMatchObject({
    node: 'node-b',
    outcome: 'refused',
    refusal: { kind: 'never-reported' },
  });
});

test('apply without the apply grant is refused 403, and nothing is pushed or recorded', async () => {
  const response = await send(appFor(checkoutWith([])), 'POST', applyPath);
  expect(response.status).toBe(403);
  expect(await response.text()).toBe('{"code":"not_granted","grant":"apply"}');
  expect(pushes).toBe(0);
  expect(runStore(database).list(nodeA)).toEqual([]);
  expect(behindStore(database).get(nodeA)).toBeUndefined();
});

test('a Node the checkout does not declare holds no grant', async () => {
  const response = await send(appFor(nodeACheckout()), 'POST', applyPath, {
    credential: pairForTest(database, nodeIdentitySchema.parse('node-c'), at(0)).cliCredential,
  });
  expect(response.status).toBe(403);
});

test('a plan for a Node the checkout does not declare names no other Node', async () => {
  const text = await (
    await send(appFor(checkoutWith([])), 'POST', planPath, {
      credential: pairForTest(database, nodeIdentitySchema.parse('node-c'), at(0)).cliCredential,
    })
  ).text();
  expect(planAnswerSchema.parse(JSON.parse(text))).toMatchObject({
    node: 'node-c',
    outcome: 'refused',
    refusal: { detail: notDeclaredDetail, kind: 'not-declared' },
  });
  expect(text).not.toContain('node-a');
  expect(text).not.toContain('node-b');
});

test('a plan the Hub fails to make answers a fixed detail, and the Hub warns with the cause', async () => {
  const checkout = checkoutWith([]);
  writeFileSync(join(checkout, 'layers/base/harnesses.yaml'), 'unclosed: [layer-text-12345\n');
  const text = await (await send(appFor(checkout), 'POST', planPath)).text();
  expect(planAnswerSchema.parse(JSON.parse(text))).toMatchObject({
    outcome: 'refused',
    refusal: { detail: planningFailedDetail, kind: 'planning-failed' },
  });
  expect(text).not.toContain('layer-text-12345');
  expect(warnings.join('\n')).toContain('node-a');
});

test('apply with the grant pushes the plan when the digest is the plan’s, or when none is named', async () => {
  const app = appFor(checkoutWith(['apply']));
  const planned = planAnswerSchema.parse(await (await send(app, 'POST', planPath)).json());
  if (planned.outcome !== 'planned') {
    throw new Error('Not planned.');
  }
  const response = await send(app, 'POST', applyPath, { body: { digest: planned.digest } });
  expect(response.status).toBe(200);
  const answer = applyAnswerSchema.parse(await response.json());
  expect(answer).toMatchObject({
    digest: planned.digest,
    held: [],
    node: 'node-a',
    outcome: 'pushed',
  });
  expect(pushes).toBe(1);
  const run = answer.outcome === 'pushed' ? answer.run : undefined;
  expect(
    runStore(database)
      .list(nodeA)
      .map((each) => each.run),
  ).toEqual([run]);
});

test('apply pushes nothing and changes nothing when the plan changed since the digest it names', async () => {
  const before = planAnswerSchema.parse(
    await (await send(appFor(checkoutWith(['apply'])), 'POST', planPath)).json(),
  );
  // The checkout changed between the plan and the apply.
  const app = appFor(checkoutWith(['apply'], 'export A=2\n'));
  const digest = before.outcome === 'planned' ? before.digest : '';
  const answer = applyAnswerSchema.parse(
    await (await send(app, 'POST', applyPath, { body: { digest } })).json(),
  );
  expect(answer.outcome).toBe('plan-changed');
  expect(answer.outcome === 'plan-changed' ? answer.digest : digest).not.toBe(digest);
  expect(pushes).toBe(0);
  expect(runStore(database).list(nodeA)).toEqual([]);
  expect(behindStore(database).get(nodeA)).toBeUndefined();
});

test('a report between the plan and the apply changes the plan, and nothing is pushed', async () => {
  const app = appFor(checkoutWith(['apply']));
  const before = planAnswerSchema.parse(await (await send(app, 'POST', planPath)).json());
  reporter.report({
    observed: { git: { provider: 'git', status: 'absent', summary: 'still' } },
    version,
  });
  const digest = before.outcome === 'planned' ? before.digest : '';
  const answer = applyAnswerSchema.parse(
    await (await send(app, 'POST', applyPath, { body: { digest } })).json(),
  );
  expect(answer.outcome).toBe('plan-changed');
  expect(pushes).toBe(0);
});

test('a report that lands after the digest check, before the push, answers the new plan, and nothing is pushed', async () => {
  const checkout = checkoutWith(['apply']);
  const before = planAnswerSchema.parse(
    await (await send(appFor(checkout), 'POST', planPath)).json(),
  );
  const pusher = pusherFor();
  // The pusher's withdrawal runs after the Hub compared the digest and before it checks the state.
  const app = appFor(checkout, {
    pusher: {
      ...pusher,
      withdrawUnanswered: async (node) => {
        reporter.report({
          observed: { git: { provider: 'git', status: 'absent', summary: 'still' } },
          version,
        });
        await pusher.withdrawUnanswered(node);
      },
    },
  });
  const digest = before.outcome === 'planned' ? before.digest : '';
  const answer = applyAnswerSchema.parse(
    await (await send(app, 'POST', applyPath, { body: { digest } })).json(),
  );
  expect(answer.outcome).toBe('plan-changed');
  expect(answer.outcome === 'plan-changed' ? answer.digest : digest).not.toBe(digest);
  expect(pushes).toBe(0);
  expect(runStore(database).list(nodeA)).toEqual([]);
});

test('a grant removed from the checkout is refused at the next request', async () => {
  const checkout = checkoutWith(['apply']);
  const app = appFor(checkout);
  writeFileSync(join(checkout, 'fleet/hosts/node-a.yaml'), 'name: node-a\nos: debian\n');
  expect((await send(app, 'POST', applyPath)).status).toBe(403);
});

test('an apply body the Hub cannot take is malformed', async () => {
  const response = await send(appFor(checkoutWith(['apply'])), 'POST', applyPath, {
    body: { digest: 'a'.repeat(64), node: 'node-b' },
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ code: 'malformed' });
  expect(pushes).toBe(0);
});

test('without a checkout, or with one the Hub cannot read, plan and apply answer 503 before any grant check', async () => {
  const unreadable = writeCheckout({ 'fleet/hosts/node-a.yaml': 'name: node-a\nos: plan9\n' });
  const noFleet = { body: '{"code":"no_fleet_configuration"}', status: 503 };
  const apps = [appFor(undefined), appFor(unreadable)];
  const answers = await Promise.all(
    apps.flatMap((app) => [
      answered(app, 'POST', planPath),
      answered(app, 'POST', applyPath),
      answered(app, 'GET', statePath),
      answered(app, 'GET', hubRunPath(newRunIdentity())),
    ]),
  );
  expect(answers.map(({ status }) => status)).toEqual([503, 503, 200, 404, 503, 503, 200, 404]);
  expect(answers.filter(({ status }) => status === 503)).toEqual([
    noFleet,
    noFleet,
    noFleet,
    noFleet,
  ]);
  expect(pushes).toBe(0);
  // Only the checkout the Hub cannot read is warned of, once for each plan and apply.
  expect(warnings).toHaveLength(2);
  expect(warnings[0]).toContain(`The Hub cannot read its Fleet configuration at ${unreadable}`);
  expect(warnings[0]).toContain('fleet/hosts/node-a.yaml is invalid');
});

test('the run read answers a run of the caller’s Node without inputs, and 404 for any other', async () => {
  const app = appFor(checkoutWith(['apply']));
  const applied = applyAnswerSchema.parse(await (await send(app, 'POST', applyPath)).json());
  const run = applied.outcome === 'pushed' ? applied.run : newRunIdentity();
  const response = await send(app, 'GET', hubRunPath(run));
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text).not.toContain('inputs');
  expect(runRecordSchema.parse(JSON.parse(text))).toMatchObject({ node: 'node-a', run });

  const refused = await Promise.all([
    answered(app, 'GET', hubRunPath(run), { credential: others.cliCredential }),
    answered(app, 'GET', hubRunPath(newRunIdentity())),
    answered(app, 'GET', hubRunPath('not-a-run')),
  ]);
  const notFound = { body: '{"code":"not_found"}', status: 404 };
  expect(refused).toEqual([notFound, notFound, notFound]);
});

test('state answers the last report, each provider’s capture, the behind record, and the latest runs', async () => {
  const app = appFor(checkoutWith(['apply']));
  const applied = applyAnswerSchema.parse(await (await send(app, 'POST', applyPath)).json());
  const response = await send(app, 'GET', statePath);
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text).not.toContain('is absent');
  const answer = stateAnswerSchema.parse(JSON.parse(text));
  expect(answer.node).toBe('node-a');
  expect(answer.lastReport).toMatchObject({
    home: '/home/user',
    intervalSeconds: 900,
    platform: 'linux',
    versions: { agent: version },
  });
  expect(answer.providers.length).toBeGreaterThan(0);
  expect(answer.providers.every(({ outcome }) => outcome === 'ok')).toBe(true);
  expect(answer.behind).toMatchObject({ reason: 'applying' });
  expect(answer.runs).toEqual([
    expect.objectContaining({
      counts: { completed: 0, failed: 0, other: 1, skipped: 0 },
      run: applied.outcome === 'pushed' ? applied.run : undefined,
    }),
  ]);
});

test('state for a Node that never reported has no last report and every capture source missing', async () => {
  const answer = stateAnswerSchema.parse(
    await (
      await send(appFor(undefined), 'GET', statePath, { credential: others.cliCredential })
    ).json(),
  );
  expect(answer).toMatchObject({ behind: null, lastReport: null, node: 'node-b', runs: [] });
  expect(answer.providers.every(({ outcome }) => outcome === 'missing')).toBe(true);
});

// Reports one installed job, with its schedule on or off.
const observeJob = (enabled: boolean) => {
  const row = {
    digest: 'a'.repeat(64),
    enabled,
    installation: 'first',
    installedAt: at(0),
    name: 'backup',
    registered: enabled,
    schedule: { everyMinutes: 60 },
    system: false,
  };
  const data = { rows: [row], session: true, zone: 'UTC' };
  reporter.report({
    observed: { jobs: { data, provider: 'jobs', status: 'captured' } },
    version,
  });
};

test('state names the jobs that no schedule starts, and nothing while every job has one', async () => {
  const app = appFor(undefined);
  const jobs = async () =>
    stateAnswerSchema.parse(await (await send(app, 'GET', statePath)).json()).unscheduledJobs;
  expect(await jobs()).toBeUndefined();
  observeJob(true);
  expect(await jobs()).toBeUndefined();
  observeJob(false);
  expect(await jobs()).toEqual(['backup']);
});

test('state names an update that needs the operator, and nothing once the Node is at the version', async () => {
  const app = appFor(undefined);
  const update = async () =>
    stateAnswerSchema.parse(await (await send(app, 'GET', statePath)).json()).update;
  expect(await update()).toBeUndefined();
  const updates = updateStore(database);
  updates.startStep(nodeA, version, 1, newAttemptIdentity(), 'schedule', now());
  updates.endStep(nodeA, 'failed', 'It failed.', 'operator', now());
  expect(await update()).toMatchObject({
    detail: expect.stringContaining('It failed.'),
    state: 'operator',
  });
  updates.settle(nodeA, version, now());
  expect(await update()).toBeUndefined();
});

test('state answers the Node’s latest drift snapshot, and leaves it out when there is none', async () => {
  const app = appFor(undefined);
  const before = stateAnswerSchema.parse(await (await send(app, 'GET', statePath)).json());
  expect(before.drift).toBeUndefined();
  reporter.report({
    drift: {
      checkedAt: at(-1000),
      omitted: 2,
      things: [
        {
          detail: 'the file differs',
          formula: 'files.file',
          formulaVersion: 2,
          outcome: 'drifted',
          since: at(-5000),
          thing: 'files.file:.zshrc',
        },
      ],
    },
  });
  const after = stateAnswerSchema.parse(await (await send(app, 'GET', statePath)).json());
  expect(after.drift).toEqual({
    checkedAt: at(-1000),
    heardAt: at(0),
    omitted: 2,
    things: [
      {
        detail: 'the file differs',
        formula: 'files.file',
        formulaVersion: 2,
        heardAt: at(0),
        outcome: 'drifted',
        since: at(-5000),
        thing: 'files.file:.zshrc',
      },
    ],
  });
});

test('to an Agent credential every request is a path that does not exist', async () => {
  const app = appFor(checkoutWith(['apply']));
  const party = formatParty({ program: 'agent', version });
  const asAgent = { credential: credentials.agentCredential, party };
  const answers = await Promise.all([
    answered(app, 'POST', planPath, asAgent),
    answered(app, 'POST', applyPath, asAgent),
    answered(app, 'GET', statePath, asAgent),
    answered(app, 'GET', hubRunPath(newRunIdentity()), asAgent),
  ]);
  const notFound = { body: '{"code":"not_found"}', status: 404 };
  expect(answers).toEqual([notFound, notFound, notFound, notFound]);
  expect(pushes).toBe(0);
});

test('the checks run in order: version 426, credential 401, Fleet configuration 503, grant 403, then body 400', async () => {
  const malformedBody = { body: { node: 'node-b' } };
  const app = appFor(checkoutWith([]));
  expect(
    (
      await send(app, 'POST', applyPath, {
        ...malformedBody,
        credential: 'nope',
        party: 'cli/0.0.1',
      })
    ).status,
  ).toBe(426);
  expect(
    (await send(app, 'POST', applyPath, { ...malformedBody, credential: 'nope' })).status,
  ).toBe(401);
  expect((await send(appFor(undefined), 'POST', applyPath, malformedBody)).status).toBe(503);
  expect((await send(app, 'POST', applyPath, malformedBody)).status).toBe(403);
  expect(
    (await send(appFor(checkoutWith(['apply'])), 'POST', applyPath, malformedBody)).status,
  ).toBe(400);
});

test('stop waits for an apply in flight, so its push records its outcome before the database closes', async () => {
  const agent = Promise.withResolvers<void>();
  agentAnswers = agent.promise;
  const handlers = handlersFor(checkoutWith(['apply']));
  const applying = handlers.apply(nodeA, '{}', () => true);
  await expect.poll(() => pushes).toBe(1);
  const stopping = handlers.stop();
  const early = await Promise.race([stopping, Bun.sleep(20).then(() => 'waiting')]);
  expect(early).toBe('waiting');
  agent.resolve();
  await stopping;
  expect(
    runStore(database)
      .list(nodeA)
      .map((each) => each.outcome),
  ).toEqual(['accepted']);
  expect(applyAnswerSchema.parse(await (await applying).json()).outcome).toBe('pushed');
});

test('stop waits for an apply in flight only for its bound', async () => {
  agentAnswers = Promise.withResolvers<void>().promise;
  const handlers = handlersFor(checkoutWith(['apply']));
  void handlers.apply(nodeA, '{}', () => true);
  await expect.poll(() => pushes).toBe(1);
  await handlers.stop();
  expect(
    runStore(database)
      .list(nodeA)
      .map((each) => each.outcome),
  ).toEqual(['pending']);
});

test('an apply that reaches the push after stop pushes nothing, records nothing, and answers 503 stopping', async () => {
  const handlers = handlersFor(checkoutWith(['apply']));
  // The apply is still reading the checkout when the Hub starts to stop.
  const applying = handlers.apply(nodeA, '{}', () => true);
  await handlers.stop();
  const response = await applying;
  expect(response.status).toBe(503);
  expect(await response.text()).toBe('{"code":"stopping"}');
  expect(pushes).toBe(0);
  expect(runStore(database).list(nodeA)).toEqual([]);
});

test('an apply that waits on a withdrawal when stop is called pushes nothing, records no run, and answers 503 stopping', async () => {
  const stale = newRunIdentity();
  runStore(database).recordPending(
    nodeA,
    stale,
    reporter.log,
    [
      {
        attended: false,
        barrier: false,
        formula: 'files.file',
        formulaVersion: 2,
        id: 'files.file:old',
        inputs: { path: 'old' },
        requires: [],
      },
    ],
    at(1),
  );
  const agent = Promise.withResolvers<void>();
  withdrawalAnswers = agent.promise;
  const handlers = handlersFor(checkoutWith(['apply']));
  const applying = handlers.apply(nodeA, '{}', () => true);
  await expect.poll(() => withdrawals).toBe(1);
  const stopping = handlers.stop();
  agent.resolve();
  await stopping;
  const response = await applying;
  expect(response.status).toBe(503);
  expect(await response.text()).toBe('{"code":"stopping"}');
  expect(pushes).toBe(0);
  expect(
    runStore(database)
      .list(nodeA)
      .map((each) => [each.run, each.outcome]),
  ).toEqual([[stale, 'withdrawn']]);
});

test('an apply handed in after stop pushes nothing and answers 503 stopping', async () => {
  const handlers = handlersFor(checkoutWith(['apply']));
  await handlers.stop();
  const response = await handlers.apply(nodeA, '{}', () => true);
  expect(response.status).toBe(503);
  expect(await response.text()).toBe('{"code":"stopping"}');
  expect(pushes).toBe(0);
  expect(runStore(database).list(nodeA)).toEqual([]);
});

test('a tag grant and its removal take effect on the very next request', async () => {
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ntags: [dev]',
    'layers/base/files/.profile': 'export A=1',
    'layers/base/grants.yaml': '[apply]',
    'layers/tag-dev/grants.yaml': '["!apply"]',
  });
  const app = appFor(checkout);
  const grant = join(checkout, 'layers/tag-dev/grants.yaml');
  expect((await send(app, 'POST', planPath)).status).toBe(200);
  expect((await send(app, 'POST', applyPath)).status).toBe(403);
  writeFileSync(grant, '[apply]');
  expect(await (await send(app, 'POST', applyPath)).json()).toMatchObject({ outcome: 'pushed' });
  writeFileSync(grant, '["!apply"]');
  expect((await send(app, 'POST', applyPath)).status).toBe(403);
  writeFileSync(grant, '[apply, manage]');
  expect((await send(app, 'POST', applyPath)).status).toBe(503);
  expect(warnings.join(' ')).toContain('layers/tag-dev/grants.yaml');
  expect(pushes).toBe(1);
});

test.each(['layers/base/grants.yaml', 'fleet/hosts/node-a.yaml'])(
  'unrecognized YAML tags in %s never grant apply',
  async (path) => {
    const checkout = checkoutWith([]);
    const prefix = path.startsWith('fleet/') ? 'name: node-a\nos: debian\ngrants: ' : '';
    writeFileSync(join(checkout, path), `${prefix}[!apply apply]`);
    const app = appFor(checkout);
    expect((await send(app, 'POST', applyPath)).status).toBe(503);
    expect(warnings.join(' ')).toContain(path);
    expect(pushes).toBe(0);
  },
);

test('a Node can remove a disputed grant, and a contradictory Node scope fails closed', async () => {
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ntags: [a,b]\ngrants: ["!apply"]',
    'layers/host-node-a/grants.yaml': '[]',
    'layers/tag-a/grants.yaml': '[apply]',
    'layers/tag-b/grants.yaml': '["!apply"]',
  });
  const app = appFor(checkout);
  expect((await send(app, 'POST', applyPath)).status).toBe(403);
  writeFileSync(join(checkout, 'layers/host-node-a/grants.yaml'), '[apply]');
  expect((await send(app, 'POST', applyPath)).status).toBe(503);
  expect(pushes).toBe(0);
});

test('sudo requires a matching approval and a current Agent that confirms its capability', async () => {
  const app = appFor(checkoutWith(['apply']));
  const plan = await send(app, 'POST', planPath, { body: { sudo: true } });
  const answer = planAnswerSchema.parse(await plan.json());
  if (answer.outcome !== 'planned') {
    throw new Error('no plan');
  }
  const { digest } = answer;
  expect(answer.plan.sudo).toBe(true);
  await expect(
    (await send(app, 'POST', applyPath, { body: { digest } })).json(),
  ).resolves.toMatchObject({ outcome: 'plan-changed' });
  const sudoPassword = 'stand-in';
  expect((await send(app, 'POST', applyPath, { body: { sudoPassword } })).status).toBe(400);
  expect(
    (await send(appFor(checkoutWith([])), 'POST', applyPath, { body: { digest, sudoPassword } }))
      .status,
  ).toBe(403);
  const result = await answered(app, 'POST', applyPath, { body: { digest, sudoPassword } });
  expect(result.body).not.toContain(sudoPassword);
  expect(JSON.parse(result.body)).toMatchObject({ outcome: 'not-pushed' });
  expect(pushes).toBe(0);
  expect(runStore(database).list(nodeA)).toEqual([]);
});

test('state reports undeclared dependencies and updates, without exposing kept checks', async () => {
  const packages = {
    installed: true,
    otherOwner: true,
    rows: [
      {
        declared: false,
        installedByHandspike: false,
        kind: 'formula',
        manager: 'brew',
        name: 'tool',
        outdated: true,
        reason: 'dependency',
        versions: ['1'],
      },
    ],
    writable: false,
  };
  reporter.report({
    observed: {
      packages: {
        data: {
          ...packages,
          checks: [],
          markers: [],
          selection: 'a'.repeat(64),
        },
        provider: 'packages',
        status: 'captured',
        summary: '',
      },
    },
    platform: 'darwin',
  });
  const app = appFor(undefined);
  const state = async () =>
    stateAnswerSchema.parse(await (await send(app, 'GET', statePath)).json());
  expect((await state()).packages).toEqual(packages);
  reporter.report({
    observed: { packages: { provider: 'packages', status: 'failed', summary: 'failed listing' } },
    platform: 'darwin',
  });
  const failed = await state();
  expect(failed.packages).toBeUndefined();
  expect(failed.providers).toContainEqual({ outcome: 'failed', provider: 'packages' });
});

test("state reports mise's tools and writability, without its kept checks or configuration", async () => {
  const mise = {
    installed: true,
    rows: [
      {
        declared: true,
        installedByHandspike: true,
        manager: 'mise',
        name: 'node',
        outdated: false,
        reason: 'direct',
        versions: ['22.4.1'],
      },
      {
        declared: false,
        installedByHandspike: false,
        manager: 'mise',
        name: 'npm:prettier',
        reason: 'unknown',
        versions: ['3.3.3'],
      },
    ],
    writable: false,
  };
  const homebrew = { installed: false, otherOwner: false, rows: [], writable: false };
  reporter.report({
    observed: {
      packages: {
        data: {
          ...homebrew,
          checks: [],
          markers: [],
          mise: {
            ...mise,
            checks: [],
            markers: ['packages.item:mise:ripgrep'],
            selection: 'b'.repeat(64),
            tools: [
              {
                files: ['~/.config/mise/conf.d/handspike.toml'],
                met: true,
                name: 'node',
                prunable: [],
                requested: '22',
                source: '~/.config/mise/conf.d/handspike.toml',
              },
            ],
          },
          selection: 'a'.repeat(64),
        },
        provider: 'packages',
        status: 'captured',
        summary: '',
      },
    },
  });
  const answer = await (await send(appFor(undefined), 'GET', statePath)).json();
  expect(answer).toMatchObject({ packages: { ...homebrew, mise } });
  expect(JSON.stringify(answer)).not.toMatch(/selection|markers|tools|handspike\.toml/u);
  expect(stateAnswerSchema.parse(answer).packages?.mise).toEqual(mise);
});

test("state reports apt's packages, index and dpkg state, without its kept checks or removals", async () => {
  const apt = {
    installed: true,
    interrupted: false,
    refreshedAt: '2026-12-15T23:48:40.000Z',
    rows: [
      {
        architecture: 'arm64',
        declared: true,
        held: false,
        installedByHandspike: true,
        manager: 'apt',
        name: 'curl',
        outdated: true,
        reason: 'direct',
        versions: ['8.14.1-2+deb13u7'],
      },
      {
        architecture: 'armhf',
        declared: false,
        held: true,
        installedByHandspike: false,
        manager: 'apt',
        name: 'libc6:armhf',
        reason: 'dependency',
        versions: ['2.41-12+deb13u6'],
      },
    ],
  };
  const homebrew = { installed: false, otherOwner: false, rows: [], writable: false };
  reporter.report({
    observed: {
      packages: {
        data: {
          ...homebrew,
          apt: {
            ...apt,
            checks: [],
            held: [],
            markers: ['packages.item:apt:jq'],
            removals: [{ name: 'wget', others: ['git'] }],
            selection: 'c'.repeat(64),
          },
          checks: [],
          markers: [],
          selection: 'a'.repeat(64),
        },
        provider: 'packages',
        status: 'captured',
        summary: '',
      },
    },
  });
  const answer = await (await send(appFor(undefined), 'GET', statePath)).json();
  expect(answer).toMatchObject({ packages: { ...homebrew, apt } });
  expect(JSON.stringify(answer)).not.toMatch(/selection|markers|removals|wget/u);
  expect(stateAnswerSchema.parse(answer).packages?.apt).toEqual(apt);
});

// The one-run sudo password through the Hub: it reaches the Agent's push and nothing the
// Hub keeps or answers, its database, the database's log, a `VACUUM INTO` copy of it, the run read,
// or state, when the Agent echoes it back, when the push is interrupted, and when the Hub pushes
// the Node's work again afterwards. Each value is a phrase of plain words, which no redaction by
// shape removes.

/** An authorized apply of node-a's checkout with `sudoPassword`: its answer's status and text. */
async function authorizedApply(app: ReturnType<typeof appFor>, sudoPassword: string) {
  const planned = planAnswerSchema.parse(
    await (await send(app, 'POST', planPath, { body: { sudo: true } })).json(),
  );
  if (planned.outcome !== 'planned') {
    throw new Error('no plan');
  }
  return answered(app, 'POST', applyPath, { body: { digest: planned.digest, sudoPassword } });
}

/**
 * The files of the Hub's scratch folder that hold `password`, after a `VACUUM INTO` copy of the
 * database is made there, and the answers of the run read and state, and the warnings, that hold it.
 */
async function hubHolding(app: ReturnType<typeof appFor>, password: string) {
  backUpDatabase(database, join(folder, `backup-${String(Date.now())}.db`));
  const scan = scanFolder(folder, password);
  expect(scan.scanned).toEqual(expect.arrayContaining(['hub.db', 'hub.db-wal']));
  expect(scan.scanned.some((name) => name.startsWith('backup-'))).toBe(true);
  const reads = await Promise.all(
    runStore(database)
      .list(nodeA)
      .map(async (record) => answered(app, 'GET', hubRunPath(record.run))),
  );
  expect(reads.map((read) => read.status)).toEqual(reads.map(() => 200));
  const state = (await answered(app, 'GET', statePath)).body;
  // What the Hub warns of goes to its stderr.
  return {
    files: scan.holding,
    reads: textsHolding([...reads.map((read) => read.body), state, ...warnings], password),
  };
}

test('an Agent that echoes the sudo password in its answer leaves it in nothing the Hub keeps or answers', async () => {
  agentSudo = true;
  const password = 'lilac tunnel hums at dawn';
  const app = appFor(checkoutWith(['apply']));
  pushAnswer = async () => ({
    body: { code: 'malformed', detail: `cannot take ${password}` },
    kind: 'answer',
    status: 400,
  });
  const echoed = await authorizedApply(app, password);
  pushAnswer = async () => ({
    body: `password ${password} is no answer the run call gives`,
    kind: 'answer',
    status: 500,
  });
  const garbled = await authorizedApply(app, password);
  expect(pushedPasswords).toEqual([password, password]);
  expect(runStore(database).list(nodeA)).toHaveLength(2);
  expect(textsHolding([echoed.body, garbled.body], password)).toEqual([]);
  expect(await hubHolding(app, password)).toEqual({ files: [], reads: [] });
});

test('an authorized push interrupted by a dropped connection or a stopping Hub keeps the sudo password out of every record', async () => {
  agentSudo = true;
  const password = 'walnut ribbon crosses the bay';
  const app = appFor(checkoutWith(['apply']));
  pushAnswer = async () => ({
    kind: 'no-answer',
    reason: `The connection closed while sending ${password}`,
  });
  const dropped = await authorizedApply(app, password);
  expect(JSON.parse(dropped.body)).toMatchObject({
    outcome: 'not-pushed',
    refusal: { kind: 'no-answer' },
  });
  // A frame the connection could not take is recorded with its reason, which must not quote the
  // push.
  pushAnswer = async () => ({
    kind: 'not-reached',
    reason: `The Agent connection could not take the call, which held ${password}.`,
  });
  const refused = await authorizedApply(app, password);
  expect(JSON.parse(refused.body)).toMatchObject({
    outcome: 'not-pushed',
    refusal: { kind: 'agent-refused', refusal: expect.stringContaining('could not take') },
  });
  expect(textsHolding([dropped.body, refused.body], password)).toEqual([]);

  // The Hub stops while the Agent has yet to answer the next authorized push.
  agentAnswers = Promise.withResolvers<void>().promise;
  const handlers = handlersFor(checkoutWith(['apply']));
  const stopApp = hubApp({
    authenticate: authenticateWith(nodeCredentials(database)),
    readiness: () => undefined,
    recordReport: () => {
      throw new Error('No report is sent in these tests.');
    },
    requests: handlers,
    version,
  });
  const applying = authorizedApply(stopApp, password);
  await expect.poll(() => pushes).toBe(3);
  await handlers.stop();
  // The interrupted push is recorded and not answered; nothing the Hub keeps holds the password.
  expect(
    runStore(database)
      .list(nodeA)
      .map((each) => each.outcome),
  ).toContain('pending');
  expect(pushedPasswords).toEqual([password, password, password]);
  expect(await hubHolding(app, password)).toEqual({ files: [], reads: [] });
  void applying;
});

test('work the Hub pushes again after an authorized push went unanswered carries no sudo password', async () => {
  agentSudo = true;
  const password = 'saffron kettle naps upstairs';
  const app = appFor(checkoutWith(['apply']));
  pushAnswer = async () => ({
    kind: 'no-answer',
    reason: `The connection reset after ${password}`,
  });
  const first = await authorizedApply(app, password);
  // The push got no answer, so the Hub withdrew it and says the Node is behind.
  expect(JSON.parse(first.body)).toMatchObject({
    outcome: 'not-pushed',
    refusal: { kind: 'no-answer' },
  });
  // An ordinary apply then withdraws the unanswered run and pushes the Node's work again.
  const again = await answered(app, 'POST', applyPath, { body: {} });
  expect(JSON.parse(again.body)).toMatchObject({ outcome: 'pushed' });
  expect(withdrawals).toBeGreaterThan(0);
  expect(pushedPasswords).toEqual([password, undefined]);
  expect(textsHolding([first.body, again.body], password)).toEqual([]);
  expect(await hubHolding(app, password)).toEqual({ files: [], reads: [] });
});

function approvalRequests(app: ReturnType<typeof appFor>) {
  const preview = async (body: object) => {
    const response = await send(app, 'POST', planPath, { body });
    expect(response.status).toBe(200);
    const answer = planAnswerSchema.parse(await response.json());
    if (answer.outcome !== 'planned') {
      throw new Error(answer.refusal.kind);
    }
    return answer;
  };
  const apply = async (body: object) =>
    applyAnswerSchema.parse(await (await send(app, 'POST', applyPath, { body })).json());
  return { apply, preview };
}

test('recurring job approval requires a matching digest even when the run is otherwise identical', async () => {
  const app = appFor(checkoutWith(['apply']));
  const optIn = { approveJobs: true };
  const { preview, apply } = approvalRequests(app);
  const ordinary = await preview({});
  const approved = await preview(optIn);
  expect(approved.plan.approveJobs).toBe(true);
  expect(approved.digest).not.toBe(ordinary.digest);
  expect((await send(app, 'POST', applyPath, { body: optIn })).status).toBe(400);
  expect(await apply({ ...optIn, digest: ordinary.digest })).toMatchObject({
    outcome: 'plan-changed',
  });
  expect(await apply({ digest: approved.digest })).toMatchObject({ outcome: 'plan-changed' });
  expect(pushes).toBe(0);
  expect(await apply({ ...optIn, digest: approved.digest })).toMatchObject({ outcome: 'pushed' });
  expect(pushes).toBe(1);
});

test.each(['root', 'backup'])(
  'a recurring command as %s needs its reviewed plan and one-run sudo',
  async (account) => {
    agentSudo = true;
    reporter.report({
      formulas: [{ name: 'jobs.schedule', version: 1 }],
      observed: {
        jobs: {
          data: { accounts: [account], rows: [], session: true, zone: 'UTC' },
          provider: 'jobs',
          status: 'captured',
          summary: 'no jobs',
        },
      },
      version,
    });
    const job = {
      account,
      args: ['--daily', 'two words'],
      availability: 'unattended',
      catchUp: true,
      command: '/usr/local/bin/backup',
      log: '/var/log/backup.log',
      schedule: { everyMinutes: 15 },
    };
    const checkout = writeCheckout({
      'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ngrants: [apply]\n',
      'layers/base/jobs.yaml': JSON.stringify({ backup: job }),
    });
    const app = appFor(checkout);
    const { preview, apply } = approvalRequests(app);
    expect((await send(app, 'POST', applyPath, { body: { approveJobs: true } })).status).toBe(400);
    const sudoPassword = 'example';
    const ordinary = await preview({ sudo: true });
    expect(await apply({ digest: ordinary.digest, sudoPassword })).toMatchObject({
      held: [{ id: 'jobs.schedule:backup', reason: { jobApproval: true } }],
      outcome: 'held',
    });
    const alone = await preview({ approveJobs: true });
    expect(await apply({ approveJobs: true, digest: alone.digest })).toMatchObject({
      held: [{ id: 'jobs.schedule:backup', needsSudo: 'declared' }],
      outcome: 'held',
    });
    const previewed = await preview({ approveJobs: true, sudo: true });
    expect(previewed.plan.run).toMatchObject([
      {
        needsSudo: 'declared',
        operation: { attended: true, id: 'jobs.schedule:backup' },
      },
    ]);
    for (const value of [
      account,
      '--daily',
      'two words',
      job.command,
      job.log,
      'unattended',
      'everyMinutes',
      'catchUp',
    ]) {
      expect(previewed.plan.run[0]?.description).toContain(value);
    }
    const request = { approveJobs: true, digest: previewed.digest, sudoPassword };
    const change = (args: string[]) =>
      writeFileSync(
        join(checkout, 'layers/base/jobs.yaml'),
        JSON.stringify({ backup: { ...job, args } }),
      );
    change(['--weekly']);
    expect(await apply(request)).toMatchObject({ outcome: 'plan-changed' });
    expect(pushes).toBe(0);
    change(job.args);
    expect(await apply(request)).toMatchObject({ outcome: 'pushed' });
    expect(pushedPasswords).toEqual([sudoPassword]);
  },
);

test('a report after an unreached approved push cannot install even a managed-account job', async () => {
  agentSudo = true;
  const report = () =>
    reporter.report({
      formulas: [{ name: 'jobs.schedule', version: 1 }],
      observed: {
        jobs: {
          data: { accounts: ['root'], rows: [], session: true, zone: 'UTC' },
          provider: 'jobs',
          status: 'captured',
          summary: 'no jobs',
        },
      },
      version,
    }).sent;
  report();
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ngrants: [apply]\n',
    'layers/base/jobs.yaml': `
sync: {command: /bin/sync, log: ~/.local/state/sync.log, schedule: {everyMinutes: 15}}
backup: {command: /usr/local/bin/backup, log: /var/log/backup.log, schedule: {everyMinutes: 30}, availability: unattended, account: root}
`,
  });
  const { preview, apply } = approvalRequests(appFor(checkout));
  const authorized = await preview({ approveJobs: true, sudo: true });
  expect(authorized.plan.run).toHaveLength(2);
  pushAnswer = async () => ({ kind: 'not-reached', reason: 'The connection closed.' });
  expect(
    await apply({ approveJobs: true, digest: authorized.digest, sudoPassword: 'example' }),
  ).toMatchObject({
    outcome: 'not-pushed',
  });
  expect(behindStore(database).get(nodeA)?.reason).toBe('unreached');
  const finisher = applyFinisher({
    checkout,
    database,
    now,
    pushLocks: join(folder, 'push'),
    pusher: pusherFor(),
    version,
    warn: (message) => warnings.push(message),
  });
  await finisher.afterReport(nodeA, report());
  expect(warnings).toEqual([]);
  expect(behindStore(database).get(nodeA)?.reason).toBe('held');
  expect(pushes).toBe(1);
  expect(await apply({})).toMatchObject({
    held: [{ id: 'jobs.schedule:backup', reason: { jobApproval: true } }],
    outcome: 'pushed',
    plan: { run: [{ operation: { attended: true, id: 'jobs.schedule:sync' } }] },
  });
  expect(pushedPasswords).toEqual(['example', undefined]);
});

test('a network barrier requires a reviewed digest and explicit support even for an in-window CLI', async () => {
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ngrants: [apply]\n',
    'layers/base/scripts.yaml': "route: {changesNetwork: true, check: 'false', apply: 'true'}",
  });
  reporter.report({ formulas: [{ name: 'scripts.step', version: 2 }], version });
  const app = appFor(checkout);
  const party = 'cli/0.3.0';
  const { digest } = JSON.parse((await answered(app, 'POST', planPath, { party })).body);
  for (const body of [{}, { digest }]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- check both legacy requests before approval.
    const reply = await answered(app, 'POST', applyPath, { body, party });
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body).outcome).not.toBe('pushed');
  }
  expect(
    (await answered(app, 'POST', applyPath, { body: { digest, identity: '/key' } })).status,
  ).toBe(400);
  expect(pushes).toBe(0);
  const approved = await answered(app, 'POST', applyPath, {
    body: { approveNetwork: true, digest },
  });
  expect(JSON.parse(approved.body).outcome).toBe('pushed');
});
