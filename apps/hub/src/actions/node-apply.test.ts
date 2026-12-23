import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { networkCall } from '@handspike/api/network.js';
import { backUpDatabase, scanFolder, textsHolding } from '@handspike/testing/leaks.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { EX_CONFIG, EX_TEMPFAIL, EX_UNAVAILABLE } from '@loomcli/core';
import { key, mockProcess } from '@loomcli/testing';
import type { MockFields } from '@loomcli/testing';
import { beforeEach, expect, test } from 'vite-plus/test';

import Package from '../../package.json' with { type: 'json' };
import { accessFixture } from '../access/fixture.js';
import { hub } from '../application.js';
import { at, nodeACheckout, nodeReporter, writeCheckout } from '../apply/fixture.js';
import { pushLockFolder } from '../apply/push-lock.js';
import { recordAccessRoute } from '../database/access-routes.js';
import { agentConnections } from '../database/agent-connections.js';
import { behindStore } from '../database/behind.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { runStore } from '../database/runs.js';
import { serveLocallyForTest } from '../local/fixture.js';
import { failedNetworkChange } from '../network/fixture.js';
import { networkRecovery } from '../network/recovery.js';
import { release } from '../rollouts/fixture.js';
import { recordMissed } from '../rollouts/missed.js';
import { scriptedCalls } from '../runs/scripted-calls.js';

// `handspike-hub node apply`: the Hub's database, the serving Hub's local socket over it with the
// Fleet configuration checkout the test names, and a scripted Agent connection that accepts a push
// and then, as its reports would, ends the run with the status the test names.

let database = '';
let finish: 'completed' | 'failed' | 'skipped' | 'lost' | 'refused' | 'nothing' = 'completed';
let pushes = 0;
// The sudo password each push carried, or undefined for none.
let passwords: (string | undefined)[] = [];
const nodeA = nodeIdentitySchema.parse('node-a');

beforeEach(() => {
  finish = 'completed';
  pushes = 0;
  passwords = [];
  database = join(makeScratchDirectory('hub-node-apply'), 'hub.db');
  const opened = openDatabase(database);
  pairForTest(opened, nodeA, at(0));
  reporter = nodeReporter(opened, nodeA);
  reporter.report({ version: Package.version });
  opened.close();
});

let reporter: ReturnType<typeof nodeReporter>;

// What the Agent's reports would do: every operation ends as `finish` says, and the run ends. A
// lost run has its first operation completed earlier, with its own detail, and the rest failed by
// the loss.
function endRun(run: string): void {
  const opened = openDatabase(database);
  try {
    const when = new Date().toISOString();
    if (finish === 'lost') {
      opened
        .query(
          "UPDATE run_operation SET status = 'completed', detail = 'wrote it', status_at = ? WHERE run = ? AND position = 0",
        )
        .run(at(1), run);
      opened
        .query(
          "UPDATE run_operation SET status = 'failed', detail = 'The run was lost: the Node left its log.', status_at = ? WHERE run = ? AND status = 'pending'",
        )
        .run(when, run);
      opened
        .query("UPDATE run SET outcome = 'lost', settled_at = ?, ended_at = ? WHERE identity = ?")
        .run(when, when, run);
      return;
    }
    if (finish === 'refused') {
      opened
        .query(
          "UPDATE run_operation SET status = 'skipped', reason = 'sudo-password-refused', detail = 'sudo password refused', status_at = ? WHERE run = ? AND status = 'pending'",
        )
        .run(when, run);
      opened.query('UPDATE run SET ended_at = ? WHERE identity = ?').run(when, run);
      return;
    }
    opened
      .query(
        "UPDATE run_operation SET status = ?, detail = ?, status_at = ? WHERE run = ? AND status = 'pending'",
      )
      .run(finish, finish === 'failed' ? 'bash -n rejected it' : 'done', when, run);
    opened.query('UPDATE run SET ended_at = ? WHERE identity = ?').run(when, run);
  } finally {
    opened.close();
  }
}

const run = async (argv: string[], fields: Partial<MockFields> = {}) => {
  const mock = mockProcess({ argv, env: { HANDSPIKE_HUB_DATABASE: database }, ...fields });
  return { code: await hub.run({ process: mock }), mock };
};

// Serves the database's local socket with `checkout`, as `serve --fleet` would.
const serving = (checkout: string) =>
  serveLocallyForTest(database, { calls: agentCalls(), checkout });

// The Node's Agent connection: the status of a current Agent that can take a sudo password, and
// each push accepted, then ended as `finish` says.
const agentCalls = () =>
  scriptedCalls({
    answer: ({ body, name }) => {
      if (name === 'status') {
        return {
          body: {
            instance: '0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d',
            node: 'node-a',
            program: 'agent',
            sudo: true,
            version: Package.version,
          },
          kind: 'answer',
          status: 200,
        };
      }
      const push = body as { run: string; sudoPassword?: string };
      passwords.push(push.sudoPassword);
      pushes += 1;
      if (finish !== 'nothing') {
        setTimeout(() => endRun(push.run), 30);
      }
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
    version: Package.version,
  });

const apply = async (checkout: string, ...more: string[]) => {
  serving(checkout);
  return run(['node', 'apply', 'node-a', ...more]);
};

const behind = () => {
  const opened = openDatabase(database);
  try {
    return behindStore(opened).get(nodeA);
  } finally {
    opened.close();
  }
};

test('node apply --yes prints the plan, pushes, follows each operation, and clears the Node', async () => {
  const { code, mock } = await apply(nodeACheckout({ '.zshrc': 'export A=1\n' }), '--yes');
  expect(mock.stderr.text).toContain('Operations to send (1)');
  expect(mock.stderr.text).toContain('✓ completed');
  expect(code).toBe(0);
  expect(pushes).toBe(1);
  const result = JSON.parse(mock.stdout.text);
  expect(result.outcome).toBe('ended');
  expect(result.run.operations).toHaveLength(1);
  expect(result.run.operations[0]).not.toHaveProperty('inputs');
  // The Node stays behind until a plan after the run finds nothing left, which the report path does.
  expect(behind()?.reason).toBe('applying');
});

test('a failed operation exits non-zero and says the Hub pushes it again at a later report', async () => {
  finish = 'failed';
  const { code, mock } = await apply(nodeACheckout({ '.zshrc': 'export A=1\n' }), '--yes');
  expect(code).not.toBe(0);
  expect(mock.stderr.text).toContain('✗ failed');
  expect(mock.stderr.text).toContain('bash -n rejected it');
  expect(mock.stderr.text).toContain(
    'node-a is behind. A Hub serving with its Fleet configuration checkout pushes these again at a later report',
  );
});

test('a run with only skipped operations exits non-zero', async () => {
  finish = 'skipped';
  const { code, mock } = await apply(nodeACheckout({ '.zshrc': 'export A=1\n' }), '--yes');
  expect(code).not.toBe(0);
  expect(mock.stderr.text).toContain('0 failed, 1 skipped');
});

test('a lost run exits non-zero, quoting why it was lost', async () => {
  finish = 'lost';
  const { code, mock } = await apply(
    nodeACheckout({ '.bashrc': 'export B=1\n', '.zshrc': 'export A=1\n' }),
    '--yes',
  );
  expect(code).not.toBe(0);
  expect(mock.stderr.text).toMatch(/was lost; node-a is behind\. The run was lost: the Node left/u);
});

test('a plan whose every operation is held pushes nothing, says so, and marks the Node held', async () => {
  const opened = openDatabase(database);
  // The Agent reports no formula, so the operation is held for the one it lacks.
  nodeReporter(opened, nodeA).report({ formulas: [], version: Package.version });
  opened.close();
  const { code, mock } = await apply(nodeACheckout({ '.zshrc': 'a\n' }), '--yes');
  // Nothing was pushed and the Node is behind, so a script reads the exit as a failure: the
  // status of a push the Agent did not accept.
  expect(code).toBe(EX_TEMPFAIL);
  expect(mock.stderr.text).toContain('every operation is held back');
  expect(JSON.parse(mock.stdout.text)).toMatchObject({ node: 'node-a', outcome: 'held' });
  expect(pushes).toBe(0);
  expect(behind()?.reason).toBe('held');
});

const listedFile = {
  'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
  'fleet/procedures/update.yaml':
    'stages: [{name: only, on: {node: node-a}, rollout: [{file: "~/.zshrc"}]}]',
  'layers/base/files/.zshrc': 'a\n',
};

test('an apply with nothing left but work for a stage exits 0, says so, and leaves the Node not behind', async () => {
  const { code, mock } = await apply(writeCheckout(listedFile), '--yes');
  expect(code).toBe(0);
  expect(mock.stderr.text).toContain('it waits for stage only of procedure update to release it');
  expect(mock.stderr.text).toContain(
    'Nothing was pushed: what is left for node-a waits for stage only of procedure update.',
  );
  expect(pushes).toBe(0);
  expect(behind()).toBeUndefined();
});

test('an apply with nothing left but work for a stage exits 0 on a Node that is behind, and says that it is', async () => {
  const checkout = writeCheckout(listedFile);
  const opened = openDatabase(database);
  await release(opened, checkout, { stage: 'only' });
  recordMissed(opened, nodeA, { procedure: 'update', stage: 'only' }, 'unreached', at(1));
  opened.close();
  writeFileSync(join(checkout, 'layers/base/files/.zshrc'), 'edited\n');
  const { code, mock } = await apply(checkout, '--yes');
  expect(code).toBe(0);
  expect(mock.stderr.text).toContain(
    'Nothing was pushed: what is left for node-a waits for stage only of procedure update. node-a is behind (unreached)',
  );
  expect(pushes).toBe(0);
  expect(behind()?.reason).toBe('unreached');
});

test('an apply that sent everything a stage does not hold exits 0', async () => {
  const checkout = writeCheckout({ ...listedFile, 'layers/base/files/.other': 'b\n' });
  const { code, mock } = await apply(checkout, '--yes');
  expect(code).toBe(0);
  expect(mock.stderr.text).toContain('1 operation(s) wait for a stage of a procedure.');
  expect(pushes).toBe(1);
});

test('a plan with nothing to do says so, pushes nothing, and clears the behind record', async () => {
  const opened = openDatabase(database);
  behindStore(opened).mark(nodeA, 'unreached', 'The Agent did not answer.', undefined, at(1));
  opened.close();
  const { code, mock } = await apply(nodeACheckout(), '--yes');
  expect(code).toBe(0);
  expect(mock.stderr.text).toContain('node-a matches its configuration; nothing pushed.');
  expect(pushes).toBe(0);
  expect(behind()).toBeUndefined();
});

test('a declined confirmation pushes nothing and leaves the Node as it was', async () => {
  serving(nodeACheckout({ '.zshrc': 'a\n' }));
  const { code, mock } = await run(['node', 'apply', 'node-a'], {
    terminal: { columns: 80, keys: [`n${key.enter}`], rows: 24 },
  });
  expect(code).toBe(0);
  expect(mock.stderr.text).toContain('Nothing was pushed.');
  expect(pushes).toBe(0);
  expect(behind()).toBeUndefined();
});

test('off a terminal without --yes it names --yes and pushes nothing', async () => {
  const { code, mock } = await apply(nodeACheckout({ '.zshrc': 'a\n' }));
  expect(code).not.toBe(0);
  expect(mock.stderr.text).toContain('--yes');
  expect(pushes).toBe(0);
});

test('a plan refusal prints its message and fails', async () => {
  serving(nodeACheckout());
  const { code, mock } = await run(['node', 'apply', 'node-b', '--yes']);
  expect(code).not.toBe(0);
  expect(mock.stderr.text).toContain('node-b');
});

test('a push refusal prints why, says the Node is behind, and fails', async () => {
  const opened = openDatabase(database);
  nodeReporter(opened, nodeA).report({ version: '0.0.1' });
  opened.close();
  const { code, mock } = await apply(nodeACheckout({ '.zshrc': 'a\n' }), '--yes');
  expect(code).not.toBe(0);
  expect(mock.stderr.text).toContain(`not the Hub’s ${Package.version}`);
  expect(behind()?.reason).toBe('not-at-hub-version');
});

test('node apply takes no --fleet: the serving Hub plans from its own checkout', async () => {
  serving(nodeACheckout({ '.zshrc': 'a\n' }));
  const { code, mock } = await run([
    'node',
    'apply',
    'node-a',
    '--fleet',
    nodeACheckout(),
    '--yes',
  ]);
  // Loom refuses an option the command does not declare as a usage error.
  expect(code).toBe(2);
  expect(mock.stderr.text).toContain('--fleet');
  expect(pushes).toBe(0);
});

test('a serving Hub with no Fleet configuration fails, saying to start serve with --fleet', async () => {
  serveLocallyForTest(database);
  const { code, mock } = await run(['node', 'apply', 'node-a', '--yes']);
  expect(code).toBe(EX_CONFIG);
  expect(mock.stderr.text).toContain('--fleet');
  expect(pushes).toBe(0);
});

test('with no Hub serving the database it fails, saying to start serve, and pushes nothing', async () => {
  const { code, mock } = await run(['node', 'apply', 'node-a', '--yes']);
  expect(code).toBe(EX_UNAVAILABLE);
  expect(mock.stderr.text).toContain('handspike-hub serve');
  expect(pushes).toBe(0);
});

test('with the serving Hub stopped and its socket left, it fails as when none serves', async () => {
  const served = serving(nodeACheckout({ '.zshrc': 'a\n' }));
  await served.stop();
  writeFileSync(join(dirname(database), 'serve', 'hub.sock'), '');
  const { code, mock } = await run(['node', 'apply', 'node-a', '--yes']);
  expect(code).toBe(EX_UNAVAILABLE);
  expect(mock.stderr.text).toContain('handspike-hub serve');
});

test('a serving Hub of another version refuses it, and it says to restart the Hub’s service', async () => {
  serveLocallyForTest(database, {
    calls: agentCalls(),
    checkout: nodeACheckout({ '.zshrc': 'a\n' }),
    version: '0.0.1',
  });
  const { code, mock } = await run(['node', 'apply', 'node-a', '--yes']);
  expect(code).toBe(EX_UNAVAILABLE);
  expect(mock.stderr.text).toContain("restart the Hub's service");
  expect(pushes).toBe(0);
});

test('node apply shows the digest the CLI’s plan request gives for the Node', async () => {
  const served = serving(nodeACheckout({ '.zshrc': 'a\n' }));
  const cli = await served.requests.plan(nodeA, '');
  const { digest } = (await cli.json()) as { digest: string };
  const { code, mock } = await run([
    'node',
    'apply',
    'node-a',
    '--digest',
    '0'.repeat(64),
    '--yes',
  ]);
  expect(code).toBe(EX_TEMPFAIL);
  expect(JSON.parse(mock.stdout.text)).toMatchObject({ digest, outcome: 'plan-changed' });
  expect(pushes).toBe(0);
});

test('node apply skips the grant check and nothing else: a Node the CLI may not apply is applied', async () => {
  const checkout = nodeACheckout({ '.zshrc': 'export A=1\n' });
  const served = serving(checkout);
  const plan = (await (await served.requests.plan(nodeA, '')).json()) as { digest: string };
  const refused = await served.requests.apply(
    nodeA,
    JSON.stringify({ digest: plan.digest }),
    () => true,
  );
  expect(refused.status).toBe(403);
  const { code, mock } = await run(['node', 'apply', 'node-a', '--yes']);
  expect(code, mock.stderr.text).toBe(0);
  expect(pushes).toBe(1);
});

test('an abort while following stops the follower and leaves the run going', async () => {
  finish = 'nothing';
  serving(nodeACheckout({ '.zshrc': 'a\n' }));
  const mock = mockProcess({
    argv: ['node', 'apply', 'node-a', '--yes'],
    env: { HANDSPIKE_HUB_DATABASE: database },
  });
  setTimeout(() => mock.signals.raise('SIGTERM'), 700);
  const code = await hub.run({ process: mock });
  // Loom ends a run its signal stopped with the signal's exit code.
  expect(code).toBe(143);
  expect(mock.stderr.text).toContain('Stopped following run');
  expect(mock.stderr.text).toContain('it goes on on node-a');
  const opened = openDatabase(database);
  try {
    expect(runStore(opened).inProgress(nodeA)).toBeDefined();
  } finally {
    opened.close();
  }
});

test('a Node holding only the file formula finishes the write before apply exits EX_TEMPFAIL for the link', async () => {
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
    'layers/base/files.yaml': '"~/.other": {link: "~/.profile"}',
    'layers/base/files/.profile': 'content',
  });
  const { code, mock } = await apply(checkout, '--yes');
  expect(code).toBe(EX_TEMPFAIL);
  expect(pushes).toBe(1);
  expect(JSON.parse(mock.stdout.text)).toMatchObject({
    outcome: 'ended',
    run: { operations: [{ formula: 'files.file', status: 'completed' }] },
  });
  expect(mock.stderr.text).toContain('files.link');
});

test('a sudo hold names the command for the same Node and keeps it behind for sudo', async () => {
  const opened = openDatabase(database);
  nodeReporter(opened, nodeA).report({
    formulas: [{ name: 'scripts.step', version: 2 }],
    version: Package.version,
  });
  opened.close();
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
    'layers/base/scripts.yaml': "one: {check: 'true', apply: 'true', elevation: root}",
  });
  serving(checkout);
  const preview = await run(
    ['node', 'plan', 'node-a', '--fleet', checkout, '--database', database],
    {
      env: {},
    },
  );
  const { code, mock } = await run(['node', 'apply', 'node-a', '--database', database, '--yes'], {
    env: {},
  });
  expect(code).toBe(80);
  const next = `handspike-hub node apply node-a --database '${database}' --sudo-stdin --yes`;
  for (const response of [preview.mock, mock]) {
    expect(response.stderr.text).toContain(next);
  }
  expect(JSON.parse(mock.stdout.text)).toMatchObject({ next, reason: 'needs-sudo' });
  expect(behind()?.needsSudo).toBe(true);
  expect(pushes).toBe(0);
});

test('an ordinary digest cannot authorize a push even with --yes', async () => {
  const checkout = nodeACheckout({ '.zshrc': 'one' });
  serving(checkout);
  const ordinary = await run(['node', 'plan', 'node-a', '--fleet', checkout]);
  const { digest } = JSON.parse(ordinary.mock.stdout.text);
  const result = await run(
    ['node', 'apply', 'node-a', '--yes', '--sudo-stdin', '--digest', digest],
    { stdin: 'example\n' },
  );
  expect(result.code).not.toBe(0);
  expect(pushes).toBe(0);
  expect(JSON.parse(result.mock.stdout.text)).toMatchObject({
    outcome: 'plan-changed',
    plan: { sudo: true },
  });
});

test.each(['formula', 'inventory', 'producer'])(
  'a missing %s cannot be resolved by sudo',
  async (missing) => {
    if (missing !== 'formula') {
      const opened = openDatabase(database);
      nodeReporter(opened, nodeA).report({
        formulas: [{ name: 'scripts.step', version: 2 }],
        version: Package.version,
      });
      opened.close();
    }
    const checkout = writeCheckout({
      'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
      'layers/base/scripts.yaml':
        missing === 'producer'
          ? `
source:
  needsFacts: ['program:tool']
  outputs: [LOC]
  check: 'true'
  apply: 'true'
use:
  elevation: root
  inputs: {T: {step: source, output: LOC}}
  check: 'true'
  apply: 'true'
`
          : "wait: {elevation: sudo, needsFacts: ['program:tool'], check: 'true', apply: 'true'}",
    });
    const { code, mock } = await apply(checkout, '--yes');
    expect(code).toBe(EX_TEMPFAIL);
    expect(mock.stderr.text).not.toContain('--sudo-stdin');
    expect(behind()?.needsSudo).toBeFalsy();
    expect(pushes).toBe(0);
  },
);

// The one-run sudo password through `node apply --sudo-stdin`: it reaches the Agent's
// push, and nothing the command prints nor any file the Hub keeps, its database, the database's
// log, and a `VACUUM INTO` copy of it, whether sudo accepts it or refuses it. Each value is a
// phrase of plain words, which no redaction by shape removes.
test.each([
  ['accepts', 'completed', 0, 'silver canal rests early'],
  ['refuses', 'refused', 81, 'tangled willow reads aloud'],
] as const)(
  'when sudo %s the password, node apply prints it nowhere and keeps it in no file',
  async (_kind, ending, exitCode, password) => {
    finish = ending;
    const served = serving(nodeACheckout({ '.zshrc': 'one' }));
    const { code, mock } = await run(['node', 'apply', 'node-a', '--yes', '--sudo-stdin'], {
      stdin: `${password}\n`,
    });
    expect(code, mock.stderr.text).toBe(exitCode);
    expect(passwords).toEqual([password]);
    if (ending === 'refused') {
      expect(mock.stderr.text).toContain('sudo password refused');
    }
    const opened = openDatabase(database);
    try {
      backUpDatabase(opened, join(dirname(database), 'backup.db'));
      expect(runStore(opened).list(nodeA)).toHaveLength(1);
    } finally {
      opened.close();
    }
    const scan = scanFolder(dirname(database), password);
    expect(scan.scanned).toEqual(
      expect.arrayContaining(['backup.db', 'hub.db', join('serve', 'serve.lock')]),
    );
    expect(scan.holding).toEqual([]);
    expect(
      textsHolding([mock.stdout.text, mock.stderr.text, ...served.warnings], password),
    ).toEqual([]);
  },
);

test('node apply --yes requires the digest from node plan --approve-jobs', async () => {
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
    'layers/base/jobs.yaml':
      'backup: {command: /bin/sync, log: /var/log/sync.log, schedule: {everyMinutes: 15}, availability: unattended, account: root}',
  });
  const opened = openDatabase(database);
  reporter = nodeReporter(opened, nodeA);
  reporter.report({
    formulas: [{ name: 'jobs.schedule', version: 1 }],
    observed: {
      jobs: {
        data: { accounts: ['root'], rows: [], session: false, zone: 'UTC' },
        provider: 'jobs',
        status: 'captured',
        summary: 'no jobs',
      },
    },
    version: Package.version,
  });
  opened.close();
  serving(checkout);
  const args = ['node', 'apply', 'node-a', '--yes', '--sudo-stdin', '--approve-jobs'];
  const input = { stdin: 'example\n' };
  const missing = await run(args, input);
  expect(missing.code).not.toBe(0);
  expect(missing.mock.stderr.text).toContain('--digest');
  expect(pushes).toBe(0);

  const plan = ['node', 'plan', 'node-a', '--fleet', checkout, '--approve-jobs'];
  const withoutSudo = JSON.parse((await run(plan)).mock.stdout.text);
  expect(withoutSudo.plan.next).toContain('--approve-jobs --digest');
  const held = await run([
    'node',
    'apply',
    'node-a',
    '--yes',
    '--approve-jobs',
    '--digest',
    withoutSudo.digest,
  ]);
  expect(held.code).toBe(80);
  expect(JSON.parse(held.mock.stdout.text).next).toBe(withoutSudo.plan.next);
  const preview = await run([...plan, '--sudo']);
  expect(preview.code, preview.mock.stderr.text).toBe(0);
  const reviewed = JSON.parse(preview.mock.stdout.text);
  expect(reviewed.plan).toMatchObject({
    approveJobs: true,
    run: [{ operation: { id: 'jobs.schedule:backup' } }],
    sudo: true,
  });
  const applied = await run([...args, '--digest', reviewed.digest], input);
  expect(applied.code, applied.mock.stderr.text).toBe(0);
  expect(pushes).toBe(1);
});

test('node verify-network hands only the local service the selected administrator identity', async () => {
  let received: string | undefined;
  serveLocallyForTest(database, {
    verify: async (node, identity) => {
      expect(node).toBe(nodeA);
      received = identity;
      return { detail: 'Fresh SSH login failed.', outcome: 'held' };
    },
  });
  const { code, mock } = await run(
    ['node', 'verify-network', 'node-a', '--identity-file', 'keys/admin'],
    { cwd: '/fixture' },
  );
  expect(received).toBe('/fixture/keys/admin');
  expect(code).not.toBe(0);
  expect(mock.stderr.text).toContain('Fresh SSH login failed.');
  expect(mock.stdout.text).not.toContain('keys/admin');
});

test('the Hub operator can release an empty plan only by approving its post-check digest', async () => {
  const checkout = nodeACheckout();
  const opened = openDatabase(database);
  try {
    failedNetworkChange(opened, nodeA, at(4));
    const connection = crypto.randomUUID();
    const links = agentConnections(opened);
    let releases = 0;
    const recovery = networkRecovery({
      checkSsh: async () => {
        throw new Error('No SSH route');
      },
      database: opened,
      links: {
        call: async (node, _name, body) => {
          const request = networkCall.parse(body);
          if (request.action === 'release') {
            releases += 1;
          }
          return { body: { ...request, node }, kind: 'answer', status: 200 };
        },
        connectionFor: () => connection,
        reconnect: async () => {
          links.opened(connection, nodeA, at(5));
          links.ready(connection, at(6));
          return connection;
        },
      },
      now: () => at(8),
      pushLocks: pushLockFolder(database),
    });
    serveLocallyForTest(database, { checkout, recovery, verify: recovery.verify });
    const preview = async () =>
      JSON.parse((await run(['node', 'plan', 'node-a', '--fleet', checkout])).mock.stdout.text);
    const original = await preview();
    expect((await run(['node', 'verify-network', 'node-a'])).code).toBe(0);
    const verified = await preview();
    expect(verified.plan.recovery.proof).toBeDefined();
    const applyArgs = ['node', 'apply', 'node-a', '--yes'];
    expect((await run(applyArgs)).code).not.toBe(0);
    expect((await run([...applyArgs, '--digest', original.digest])).code).not.toBe(0);
    expect(releases).toBe(0);
    const accepted = await run([...applyArgs, '--digest', verified.digest]);
    expect(accepted.code, accepted.mock.stderr.text).toBe(0);
    expect(releases).toBe(1);
    expect(accepted.mock.stderr.text).toContain('Network hold released');
    expect(behind()).toBeUndefined();
    expect(pushes).toBe(0);
  } finally {
    opened.close();
  }
});

test('an absent Hub identity file holds an access barrier before push and is never printed', async () => {
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
    'layers/base/scripts.yaml': "route: {changesNetwork: true, check: 'true',apply: 'true'}",
  });
  const opened = openDatabase(database);
  const {
    ssh,
    context: { keyFile },
  } = await accessFixture();
  try {
    recordAccessRoute(opened, nodeA, ssh);
    nodeReporter(opened, nodeA).report({
      formulas: [{ name: 'scripts.step', version: 2 }],
      version: Package.version,
    });
  } finally {
    opened.close();
  }
  const approved = await run([
    'node',
    'plan',
    'node-a',
    '--fleet',
    checkout,
    '--identity-file',
    keyFile,
  ]);
  expect(JSON.parse(approved.mock.stdout.text).plan.run[0]?.operation.network).toBe('access');
  expect(approved.mock.stdout.text + approved.mock.stderr.text).not.toContain(keyFile);
  const args = ['--identity-file', 'missing-identity'];
  const preview = await run(['node', 'plan', 'node-a', '--fleet', checkout, ...args]);
  expect(preview.code, preview.mock.stderr.text).toBe(0);
  const detail = JSON.parse(preview.mock.stdout.text);
  expect(detail.plan.held).toMatchObject([{ id: 'scripts.step:route' }]);
  const applied = await apply(checkout, '--yes', '--digest', detail.digest, ...args);
  expect(applied.code).not.toBe(0);
  expect(applied.mock.stderr.text + applied.mock.stdout.text).not.toContain('missing-identity');
  expect(pushes).toBe(0);
});
