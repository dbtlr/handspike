import type { Database } from 'bun:sqlite';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { newInstanceIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { runsPath } from '@handspike/api/paths.js';
// The Hub's own modules are imported here alone: this test proves the CLI and the Hub fit together,
// so it serves a real Hub (AGENTS.md). Nothing the CLI runs imports them.
import { at, nodeReporter, writeCheckout } from '@handspike/hub/src/apply/fixture.js';
import { behindStore } from '@handspike/hub/src/database/behind.js';
import { authenticateWith, nodeCredentials } from '@handspike/hub/src/database/credentials.js';
import { openDatabase } from '@handspike/hub/src/database/open.js';
import { pairForTest } from '@handspike/hub/src/database/pairing-fixture.js';
import type { TestPairing } from '@handspike/hub/src/database/pairing-fixture.js';
import { runStore } from '@handspike/hub/src/database/runs.js';
import { hubApp } from '@handspike/hub/src/http/app.js';
import { requestHandlers } from '@handspike/hub/src/requests/requests.js';
import type { ServedRequests } from '@handspike/hub/src/requests/requests.js';
import { runPusher } from '@handspike/hub/src/runs/push.js';
import { scriptedCalls } from '@handspike/hub/src/runs/scripted-calls.js';
import { issueServingCertificate, makeTrustAnchor } from '@handspike/service/hub-identity.js';
import type { ServingCertificate, TrustAnchor } from '@handspike/service/hub-identity.js';
import { backUpDatabase, scanFolder, textsHolding } from '@handspike/testing/leaks.js';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { EX_CONFIG, EX_NOPERM, EX_TEMPFAIL, EX_UNAVAILABLE } from '@loomcli/core';
import { key, mockProcess } from '@loomcli/testing';
import type { MockFields } from '@loomcli/testing';
import type { Server } from 'bun';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import Package from '../../package.json' with { type: 'json' };
import { handspike } from '../application.js';

// The CLI's plan, apply, and state against a real Hub: the Hub's HTTP application over a
// scratch database and a Fleet configuration checkout, served on the loopback, a scripted Agent
// connection that
// accepts every push, and this Node's CLI credential file in a scratch home folder. The test plays
// the Agent's reports, which carry each operation's status to the Hub.

const nodeA = nodeIdentitySchema.parse('node-a');
const now = () => new Date().toISOString();

let folder = '';
let home = '';
let checkout = '';
let database: Database;
let credentials: TestPairing;
// The Hub's trust anchor and the serving certificate it signed, made once for the file.
let anchor: TrustAnchor | undefined;
let serving: ServingCertificate | undefined;
let reporter: ReturnType<typeof nodeReporter>;
let hub: Server<undefined>;
let received: string | undefined;
let pushes: string[] = [];
// What the stand-in Agent's reports say after it accepts a push: `none` leaves the run working.
let reports: 'complete' | 'refused' | 'none' = 'complete';
// Runs before the Hub serves the next apply request, as a change that lands between plan and apply.
let beforeApply: (() => void | Promise<void>) | undefined;
// How many of the next run reads the Hub fails with HTTP 500, as a Hub that fails for a while.
let failedRunReads = 0;
// Whether the Hub never answers a run read, and how many it has left unanswered.
let hangRunReads = false;
let hungRunReads = 0;
// The requests the Hub last served.
let served: ServedRequests;

// node-a's file under fleet/hosts, with `grants`, and the text of the file it owns, `~/.zshrc`.
const writeFleet = (grants: readonly string[], zshrc = 'export A=1\n'): void => {
  mkdirSync(join(checkout, 'fleet/hosts'), { recursive: true });
  mkdirSync(join(checkout, 'layers/base/files'), { recursive: true });
  writeFileSync(
    join(checkout, 'fleet/hosts/node-a.yaml'),
    `name: node-a\nos: debian\ngrants: [${grants.join(', ')}]\n`,
  );
  writeFileSync(join(checkout, 'layers/base/files/.zshrc'), zshrc);
};

// The stand-in Agent's reports after it accepted `run`: the operation starts, then ends, and so
// does the run, a poll or so apart, so the CLI sees each status.
function playReports(run: string): void {
  const operation = runStore(database).get(run as never)?.operations[0]?.id ?? '';
  const report = (extra: { kind: 'operation' | 'run'; payload: Record<string, string> }[]) =>
    reporter.report({ extra, version: Package.version });
  setTimeout(
    () => report([{ kind: 'operation', payload: { operation, run, status: 'working' } }]),
    100,
  );
  setTimeout(
    () =>
      report([
        { kind: 'operation', payload: { detail: 'wrote it', operation, run, status: 'completed' } },
        { kind: 'run', payload: { event: 'ended', run } },
      ]),
    1300,
  );
}

// The stand-in Agent's report after it accepted `run` with a password sudo refused: every
// operation is skipped, naming the refusal, and the run ends.
function playRefusal(run: string): void {
  const operations = runStore(database).get(run as never)?.operations ?? [];
  setTimeout(() => {
    reporter.report({
      extra: [
        ...operations.map((op) => ({
          kind: 'operation' as const,
          payload: {
            detail: 'sudo password refused',
            operation: op.id,
            reason: 'sudo-password-refused',
            run,
            status: 'skipped',
          },
        })),
        { kind: 'run' as const, payload: { event: 'ended', run } },
      ],
      version: Package.version,
    });
  }, 100);
}

// The Node's Agent connection: the status of a current Agent that can take a sudo password, and
// each push accepted, then played through the Agent's reports as `reports` says.
const agentCalls = () =>
  scriptedCalls({
    answer: ({ body, name }) => {
      if (name === 'status') {
        return {
          body: {
            instance: newInstanceIdentity(),
            node: nodeA,
            program: 'agent',
            sudo: true,
            version: Package.version,
          },
          kind: 'answer',
          status: 200,
        };
      }
      const { run, sudoPassword } = body as { run: string; sudoPassword?: string };
      received = sudoPassword;
      pushes.push(run);
      if (reports === 'complete') {
        playReports(run);
      }
      if (reports === 'refused') {
        playRefusal(run);
      }
      return {
        body: {
          entry: { digest: 'c'.repeat(64), log: reporter.log, sequence: 1000 },
          outcome: 'accepted',
          run,
        },
        kind: 'answer',
        status: 202,
      };
    },
    version: Package.version,
  });

const serve = (forCheckout: string | undefined): Server<undefined> => {
  const requests = requestHandlers({
    checkout: forCheckout,
    database,
    now,
    pushLocks: join(folder, 'push'),
    pusher: runPusher({ calls: agentCalls(), database, now, version: Package.version }),
    warn: () => undefined,
  });
  served = requests;
  const app = hubApp({
    authenticate: authenticateWith(nodeCredentials(database)),
    readiness: () => undefined,
    recordReport: () => {
      throw new Error('The stand-in Agent reports straight into the database.');
    },
    requests: {
      ...requests,
      apply: async (node: NodeIdentity, body: string, accepted: () => boolean) => {
        const before = beforeApply;
        beforeApply = undefined;
        await before?.();
        return requests.apply(node, body, accepted);
      },
      run: (node: NodeIdentity, run: string) => {
        if (failedRunReads > 0) {
          failedRunReads -= 1;
          return Response.json({ code: 'internal' }, { status: 500 });
        }
        return requests.run(node, run);
      },
    },
    version: Package.version,
  });
  return Bun.serve({
    fetch: async (request) => {
      if (hangRunReads && new URL(request.url).pathname.startsWith(`${runsPath}/`)) {
        hungRunReads += 1;
        return Promise.withResolvers<Response>().promise;
      }
      return app.fetch(request);
    },
    hostname: '127.0.0.1',
    port: 0,
    tls: { cert: serving?.cert ?? '', key: serving?.key ?? '' },
  });
};

beforeEach(async () => {
  folder = makeScratchDirectory('cli-requests');
  anchor ??= await makeTrustAnchor(runOpenssl);
  serving ??= await issueServingCertificate({
    anchor,
    names: ['127.0.0.1'],
    run: runOpenssl,
    workFolder: folder,
  });
  home = join(folder, 'home');
  checkout = writeCheckout({});
  writeFleet([]);
  pushes = [];
  reports = 'complete';
  beforeApply = undefined;
  failedRunReads = 0;
  hangRunReads = false;
  hungRunReads = 0;
  database = openDatabase(join(folder, 'hub.db'));
  credentials = pairForTest(database, nodeA, at(0));
  reporter = nodeReporter(database, nodeA);
  reporter.report({ version: Package.version });
  hub = serve(checkout);
  pair(hub);
});

afterEach(async () => {
  await hub.stop(true);
  database.close();
});

// Writes the CLI's credential file, as the Agent's `pair` does, naming `server` as the Hub and
// holding the anchor that signed its certificate, or the fields `change` gives.
function pair(server: Server<undefined>, change: Record<string, unknown> = {}): void {
  mkdirSync(join(home, '.local/state/handspike'), { recursive: true });
  writeFileSync(
    join(home, '.local/state/handspike/credential.json'),
    JSON.stringify({
      credential: credentials.cliCredential,
      hub_anchor: anchor?.certificate,
      hub_origin: `https://127.0.0.1:${server.port}`,
      node: 'node-a',
      ...change,
    }),
  );
}

const cli = async (argv: string[], fields: Partial<MockFields> = {}) => {
  const mock = mockProcess({ argv, env: { HOME: home }, ...fields });
  return { code: await handspike.run({ process: mock }), mock };
};

const answerYes = { terminal: { columns: 200, keys: [`y${key.enter}`], rows: 24 } };

test('plan and state need no grant: plan prints the plan and gives its digest', async () => {
  const plan = await cli(['plan']);
  expect(plan.code).toBe(0);
  expect(plan.mock.stderr.text).toContain('Operations to send (1)');
  const answer = JSON.parse(plan.mock.stdout.text);
  expect(answer).toMatchObject({ node: 'node-a', outcome: 'planned' });
  expect(answer.digest).toMatch(/^[0-9a-f]{64}$/u);
  expect(JSON.stringify(answer)).not.toContain('export A=1');

  const state = await cli(['state']);
  expect(state.code).toBe(0);
  expect(JSON.parse(state.mock.stdout.text)).toMatchObject({ behind: null, node: 'node-a' });
  expect(state.mock.stderr.text).toContain('node-a last reported at');
  expect(pushes).toEqual([]);
});

test('apply without the apply grant is refused, and nothing is pushed or recorded', async () => {
  const { code, mock } = await cli(['apply', '--yes']);
  expect(code).toBe(EX_NOPERM);
  expect(mock.stderr.text).toContain('does not hold the apply grant');
  expect(mock.stderr.text).toContain('grants.yaml');
  expect(pushes).toEqual([]);
  expect(runStore(database).list(nodeA)).toEqual([]);
});

test('apply with the grant shows the plan, asks, pushes it, and prints each status until the run ends', async () => {
  writeFleet(['apply']);
  const { code, mock } = await cli(['apply'], answerYes);
  expect(mock.stderr.text).toContain('Operations to send (1)');
  expect(mock.stderr.text).toContain('Push 1 operation(s) to node-a?');
  expect(mock.stderr.text).toContain(`Pushed run ${pushes[0] ?? ''} to node-a.`);
  expect(mock.stderr.text).toMatch(
    /→ working write ~\/\.zshrc\n.*✓ completed write ~\/\.zshrc: wrote it/u,
  );
  expect(mock.stderr.text).toContain('ended: 1 completed, 0 failed, 0 skipped.');
  expect(code).toBe(0);
  expect(pushes).toHaveLength(1);
  const result = JSON.parse(mock.stdout.text);
  expect(result).toMatchObject({ outcome: 'ended', run: pushes[0] });
  expect(result.record.operations[0]).toMatchObject({ status: 'completed' });
  expect(result.record.operations[0]).not.toHaveProperty('inputs');

  const run = await cli(['state', '--run', pushes[0] ?? '']);
  expect(run.code).toBe(0);
  expect(JSON.parse(run.mock.stdout.text)).toMatchObject({
    endedAt: expect.any(String),
    run: pushes[0],
  });
});

test('a declined question pushes nothing', async () => {
  writeFleet(['apply']);
  const { code, mock } = await cli(['apply'], {
    terminal: { columns: 80, keys: [`n${key.enter}`], rows: 24 },
  });
  expect(code).toBe(0);
  expect(mock.stderr.text).toContain('Nothing was pushed.');
  expect(pushes).toEqual([]);
});

test('apply with the digest of an earlier plan pushes nothing when the checkout changed since', async () => {
  writeFleet(['apply']);
  const { digest } = JSON.parse((await cli(['plan'])).mock.stdout.text);
  writeFleet(['apply'], 'export A=2\n');
  const { code, mock } = await cli(['apply', '--yes', '--digest', digest]);
  expect(code).toBe(EX_TEMPFAIL);
  expect(mock.stderr.text).toContain(`not the one with digest ${digest}`);
  expect(JSON.parse(mock.stdout.text)).toMatchObject({ outcome: 'plan-changed' });
  expect(JSON.parse(mock.stdout.text).digest).not.toBe(digest);
  expect(pushes).toEqual([]);
  expect(runStore(database).list(nodeA)).toEqual([]);
});

test('apply with a digest the plan no longer has fails without asking, and pushes nothing', async () => {
  writeFleet(['apply']);
  const { digest } = JSON.parse((await cli(['plan'])).mock.stdout.text);
  writeFleet(['apply'], 'export A=2\n');
  const { code, mock } = await cli(['apply', '--digest', digest], answerYes);
  expect(code).toBe(EX_TEMPFAIL);
  expect(mock.stderr.text).not.toContain('Push 1 operation(s)');
  expect(mock.stderr.text).toContain(`not the one with digest ${digest}`);
  const result = JSON.parse(mock.stdout.text);
  expect(result).toMatchObject({ outcome: 'plan-changed' });
  expect(result.digest).not.toBe(digest);
  expect(pushes).toEqual([]);
});

test('at a terminal, a plan that changed before the apply is shown and asked about again', async () => {
  writeFleet(['apply']);
  beforeApply = () => writeFleet(['apply'], 'export A=2\n');
  const { code, mock } = await cli(['apply'], {
    terminal: { columns: 80, keys: [`y${key.enter}`, `y${key.enter}`], rows: 24 },
  });
  expect(mock.stderr.text).toContain('changed since it was shown; nothing was pushed');
  expect(code).toBe(0);
  expect(pushes).toHaveLength(1);
});

test('stopping apply while it follows stops only the following: the run goes on', async () => {
  writeFleet(['apply']);
  reports = 'none';
  const mock = mockProcess({ argv: ['apply', '--yes'], env: { HOME: home } });
  const running = handspike.run({ process: mock });
  await expect.poll(() => pushes.length).toBe(1);
  mock.signals.raise('SIGINT');
  expect(await running).toBe(130);
  expect(mock.stderr.text).toContain(
    `Stopped following run ${pushes[0] ?? ''}; it goes on on node-a.`,
  );
  expect(runStore(database).inProgress(nodeA)?.run).toBe(pushes[0]);
});

test('stopping apply while the Hub leaves a run read unanswered stops the following: the run goes on', async () => {
  writeFleet(['apply']);
  reports = 'none';
  hangRunReads = true;
  const mock = mockProcess({ argv: ['apply', '--yes'], env: { HOME: home } });
  const running = handspike.run({ process: mock });
  await expect.poll(() => hungRunReads).toBe(1);
  mock.signals.raise('SIGINT');
  expect(await running).toBe(130);
  expect(JSON.parse(mock.stdout.text)).toMatchObject({ outcome: 'stopped', run: pushes[0] });
  expect(mock.stderr.text).toContain(
    `Stopped following run ${pushes[0] ?? ''}; it goes on on node-a.`,
  );
  expect(runStore(database).inProgress(nodeA)?.run).toBe(pushes[0]);
});

test('stopping apply while it waits to read a run the Hub failed stops the following', async () => {
  writeFleet(['apply']);
  reports = 'none';
  failedRunReads = 100;
  const mock = mockProcess({ argv: ['apply', '--yes'], env: { HOME: home } });
  const running = handspike.run({ process: mock });
  await expect.poll(() => failedRunReads).toBe(99);
  mock.signals.raise('SIGINT');
  expect(await running).toBe(130);
  expect(JSON.parse(mock.stdout.text)).toMatchObject({ outcome: 'stopped', run: pushes[0] });
  expect(mock.stderr.text).toContain(
    `Stopped following run ${pushes[0] ?? ''}; it goes on on node-a.`,
  );
  expect(failedRunReads).toBe(99);
});

test('an apply the Hub takes while it stops pushes nothing, and says to try again', async () => {
  writeFleet(['apply']);
  beforeApply = async () => served.stop();
  const { code, mock } = await cli(['apply', '--yes']);
  expect(code).toBe(EX_UNAVAILABLE);
  expect(mock.stderr.text).toContain('is stopping, so it took on nothing. Try again');
  expect(pushes).toEqual([]);
  expect(runStore(database).list(nodeA)).toEqual([]);
});

test('a run read the Hub fails is read again, and the run is followed to its end', async () => {
  writeFleet(['apply']);
  failedRunReads = 2;
  const { code, mock } = await cli(['apply', '--yes']);
  expect(mock.stderr.text).toContain('ended: 1 completed, 0 failed, 0 skipped.');
  expect(code).toBe(0);
  expect(failedRunReads).toBe(0);
});

test('when the run cannot be read, apply names the pushed run, which goes on on the Node', async () => {
  writeFleet(['apply']);
  reports = 'none';
  failedRunReads = 100;
  const { code, mock } = await cli(['apply', '--yes']);
  const run = pushes[0] ?? '';
  expect(code).toBe(EX_UNAVAILABLE);
  expect(JSON.parse(mock.stdout.text)).toMatchObject({ outcome: 'pushed', run });
  expect(mock.stderr.text).toContain('failed to answer (HTTP 500)');
  expect(mock.stderr.text).toContain(`Run ${run} was pushed and goes on on node-a`);
  expect(mock.stderr.text).toContain(`handspike state --run ${run}`);
  expect(mock.stderr.text).not.toContain("Bring this CLI to the Hub's version");
});

test('invoked by name, apply without yes answers the plan and pushes nothing, and with yes answers the pushed run at once', async () => {
  writeFleet(['apply']);
  reports = 'none';
  const process = mockProcess({ env: { HOME: home } });
  const planned = await handspike.invoke(['apply'], {}, { process, view: 'json' });
  expect(planned.status).toBe('completed');
  const plan = JSON.parse(planned.status === 'completed' ? planned.output : '{}');
  expect(plan).toMatchObject({ outcome: 'planned' });
  expect(plan.digest).toMatch(/^[0-9a-f]{64}$/u);
  expect(pushes).toEqual([]);

  const pushed = await handspike.invoke(
    ['apply'],
    { options: { digest: plan.digest, yes: true } },
    { process, view: 'json' },
  );
  expect(pushed.status).toBe('completed');
  expect(JSON.parse(pushed.status === 'completed' ? pushed.output : '{}')).toMatchObject({
    digest: plan.digest,
    outcome: 'pushed',
    run: pushes[0],
  });
  expect(pushes).toHaveLength(1);
});

test('a CLI with no credential file is not paired, and says how to pair this Node again', async () => {
  const { code, mock } = await cli(['plan'], { env: { HOME: join(folder, 'elsewhere') } });
  expect(code).toBe(EX_CONFIG);
  expect(mock.stderr.text).toContain('not paired');
  expect(mock.stderr.text).toContain('handspike-agent pair');
  expect(mock.stderr.text).toContain('handspike-hub node approve');
});

test.each([
  ['holds no trust anchor, as a pairing bundle wrote it', { hub_anchor: undefined }],
  ['names a plain http Hub origin', { hub_origin: 'http://127.0.0.1:1' }],
])('a credential file that %s is not paired, and nothing is sent', async (_why, change) => {
  pair(hub, change);
  const { code, mock } = await cli(['plan']);
  expect(code).toBe(EX_CONFIG);
  expect(mock.stderr.text).toContain('Pair this Node again');
  expect(mock.stderr.text).toContain('handspike-agent pair');
  expect(mock.stderr.text).not.toContain(credentials.cliCredential);
});

test('a Hub whose certificate the anchor in the credential file did not sign is refused', async () => {
  pair(hub, { hub_anchor: (await makeTrustAnchor(runOpenssl)).certificate });
  const { code, mock } = await cli(['state']);
  expect(code).toBe(EX_UNAVAILABLE);
  expect(mock.stderr.text).toContain('not verified by the trust anchor');
  expect(mock.stderr.text).not.toContain(credentials.cliCredential);
});

test('a Hub without a Fleet configuration answers that it makes no plan, and still answers state', async () => {
  await hub.stop(true);
  hub = serve(undefined);
  pair(hub);
  const plan = await cli(['plan']);
  expect(plan.code).toBe(EX_UNAVAILABLE);
  expect(plan.mock.stderr.text).toContain('without a Fleet configuration, or cannot read');
  expect(plan.mock.stderr.text).toContain("as the Hub's log says");
  expect((await cli(['state'])).code).toBe(0);
});

test('no message names the credential', async () => {
  const runs = await Promise.all([cli(['plan']), cli(['apply', '--yes']), cli(['state'])]);
  for (const { mock } of runs) {
    expect(mock.stderr.text + mock.stdout.text).not.toContain(credentials.cliCredential);
  }
});

test('only an approved command line can supply one password, and only the push carries it', async () => {
  writeFleet(['apply']);
  const stdin = 'fake-value\n';
  const argv = ['apply', '--sudo-stdin'];
  const unapproved = await cli(argv, { stdin });
  expect(unapproved.mock.stderr.text).toContain('--yes');
  const byName = await handspike.invoke(
    ['apply'],
    { options: { yes: true, 'sudo-stdin': true } },
    { process: mockProcess({ env: { HOME: home }, stdin }) },
  );
  expect(byName.status).not.toBe('completed');
  for (const bad of ['', 'one\ntwo', 'a\0b']) {
    const invalid = await cli([...argv, '--yes'], { stdin: bad });
    expect(invalid.code).not.toBe(0);
  }
  expect(pushes).toEqual([]);
  const { code, mock } = await cli([...argv, '--yes'], { stdin });
  expect(code, mock.stderr.text).toBe(0);
  expect(received).toBe('fake-value');
  expect(pushes).toHaveLength(1);
  expect(
    mock.stdout.text + mock.stderr.text + JSON.stringify(runStore(database).list(nodeA)),
  ).not.toContain('fake-value');
});

// The one-run sudo password through the CLI: it reaches the Agent's push, and nothing
// the CLI prints nor any file the Hub keeps, its database, the database's log, and a `VACUUM INTO`
// copy of it, whether sudo accepts the password or refuses it. Each value is a phrase of plain
// words, which no redaction by shape removes.
test.each([
  ['accepts', 'complete', 0, 'hollow meadow tilts east'],
  ['refuses', 'refused', 81, 'pebble lantern sleeps north'],
] as const)(
  'when sudo %s the password, apply --sudo-stdin prints it nowhere and the Hub keeps it in no file',
  async (_kind, played, exitCode, password) => {
    writeFleet(['apply']);
    reports = played;
    const { code, mock } = await cli(['apply', '--sudo-stdin', '--yes'], {
      stdin: `${password}\n`,
    });
    expect(code, mock.stderr.text).toBe(exitCode);
    expect(received).toBe(password);
    if (played === 'refused') {
      expect(mock.stderr.text).toContain('sudo password refused');
    }
    const state = await cli(['state']);
    backUpDatabase(database, join(folder, 'backup.db'));
    const scan = scanFolder(folder, password);
    expect(scan.scanned).toEqual(expect.arrayContaining(['backup.db', 'hub.db', 'hub.db-wal']));
    expect(scan.holding).toEqual([]);
    expect(
      textsHolding(
        [mock.stdout.text, mock.stderr.text, state.mock.stdout.text, state.mock.stderr.text],
        password,
      ),
    ).toEqual([]);
  },
);

function reportRootStep() {
  reporter.report({
    version: Package.version,
    formulas: [
      { name: 'files.file', version: 4 },
      { name: 'scripts.step', version: 2 },
    ],
  });
  writeFileSync(
    join(checkout, 'layers/base/scripts.yaml'),
    "setup: {check: 'true', apply: 'true', elevation: root}",
  );
}

test('MCP gives the ordinary plan and a command, and approved MCP pushes only independent work', async () => {
  writeFleet(['apply']);
  reportRootStep();
  const process = mockProcess({ env: { HOME: home } });
  reports = 'none';
  const invoke = async (yes: boolean) => {
    const result = await handspike.invoke(
      ['apply'],
      { options: { yes } },
      { process, view: 'json' },
    );
    if (result.status !== 'completed') {
      throw new Error(result.status);
    }
    return JSON.parse(result.output) as unknown;
  };
  expect(await invoke(false)).toMatchObject({
    next: 'handspike apply --sudo-stdin --yes',
    outcome: 'planned',
  });
  expect(pushes).toHaveLength(0);
  expect(await invoke(true)).toMatchObject({
    next: 'handspike apply --sudo-stdin --yes',
    outcome: 'pushed',
    run: pushes[0],
  });
  expect(pushes).toHaveLength(1);
  expect(received).toBeUndefined();
});

test('plan --sudo previews the authorized selection without a password or apply grant', async () => {
  reportRootStep();
  const ordinary = JSON.parse((await cli(['plan'])).mock.stdout.text);
  expect(ordinary.plan.held).toMatchObject([{ id: 'scripts.step:setup' }]);
  const { code, mock } = await cli(['plan', '--sudo']);
  expect(code, mock.stderr.text).toBe(0);
  const preview = JSON.parse(mock.stdout.text);
  expect(preview.plan).toMatchObject({ sudo: true, held: [] });
  expect(preview.plan.run).toContainEqual(
    expect.objectContaining({ operation: expect.objectContaining({ id: 'scripts.step:setup' }) }),
  );
  expect(preview.digest).not.toBe(ordinary.digest);
  expect(pushes).toEqual([]);
  expect(runStore(database).list(nodeA)).toEqual([]);
});

test('a change a procedure’s stage lists is held on the Node’s own CLI, which names the stage and exits 0', async () => {
  writeFleet(['apply']);
  mkdirSync(join(checkout, 'fleet/procedures'), { recursive: true });
  writeFileSync(
    join(checkout, 'fleet/procedures/update.yaml'),
    'stages: [{name: only, on: {node: node-a}, rollout: [{file: "~/.zshrc"}]}]\n',
  );
  const plan = await cli(['plan']);
  expect(plan.mock.stderr.text).toContain(
    'it waits for stage only of procedure update to release it',
  );
  const { code, mock } = await cli(['apply', '--yes']);
  expect(code, mock.stderr.text).toBe(0);
  expect(mock.stderr.text).toContain(
    'what is left for node-a waits for stage only of procedure update.',
  );
  expect(JSON.parse(mock.stdout.text)).toMatchObject({ behind: null, outcome: 'held' });

  // A Node that is behind exits the same way, and the command says that it is. The mark is later than
  // the plan, which does not clear it.
  const later = new Date(Date.now() + 60_000).toISOString();
  behindStore(database).mark(nodeA, 'unreached', 'The Agent did not answer.', undefined, later);
  const again = await cli(['apply', '--yes']);
  expect(again.code, again.mock.stderr.text).toBe(0);
  expect(again.mock.stderr.text).toContain(
    'waits for stage only of procedure update. node-a is behind (unreached)',
  );
  expect(pushes).toEqual([]);
});

test('apply --yes cannot supply the digest for --approve-jobs', async () => {
  writeFleet(['apply']);
  const args = ['apply', '--approve-jobs', '--sudo-stdin', '--yes'];
  const input = { stdin: 'example\n' };
  const missing = await cli(args, input);
  expect(missing.code).not.toBe(0);
  expect(missing.mock.stderr.text).toContain('--digest');
  const ordinary = await cli(['plan', '--sudo']);
  const mismatch = await cli(
    [...args, '--digest', JSON.parse(ordinary.mock.stdout.text).digest],
    input,
  );
  expect(JSON.parse(mismatch.mock.stdout.text)).toMatchObject({ outcome: 'plan-changed' });
  expect(pushes).toEqual([]);

  const preview = await cli(['plan', '--sudo', '--approve-jobs']);
  expect(preview.code, preview.mock.stderr.text).toBe(0);
  const reviewed = JSON.parse(preview.mock.stdout.text);
  expect(reviewed.plan).toMatchObject({ approveJobs: true, sudo: true });
  const applied = await cli([...args, '--digest', reviewed.digest], input);
  expect(applied.code, applied.mock.stderr.text).toBe(0);
  expect(pushes).toHaveLength(1);
});

test('a network change needs an explicit digest even with --yes or MCP confirmation', async () => {
  writeFleet(['apply']);
  reportRootStep();
  writeFileSync(
    join(checkout, 'layers/base/scripts.yaml'),
    "route: {changesNetwork: true, check: 'false', apply: 'true'}",
  );
  reports = 'none';
  const process = mockProcess({ env: { HOME: home } });
  const implicit = await handspike.invoke(
    ['apply'],
    { options: { yes: true } },
    { process, view: 'json' },
  );
  expect(implicit.status).toBe('failed');
  const command = await cli(['apply', '--yes']);
  expect(command.code).not.toBe(0);
  expect(command.mock.stderr.text).toContain('--digest');
  expect(pushes).toEqual([]);
  const { digest } = JSON.parse((await cli(['plan'])).mock.stdout.text);
  const explicit = await handspike.invoke(
    ['apply'],
    { options: { yes: true, digest } },
    { process, view: 'json' },
  );
  expect(explicit.status).toBe('completed');
  expect(pushes).toHaveLength(1);
});
