import { dirname, join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { backUpDatabase, scanFolder, textsHolding } from '@handspike/testing/leaks.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { EX_TEMPFAIL } from '@loomcli/core';
import { key, mockProcess } from '@loomcli/testing';
import type { MockFields } from '@loomcli/testing';
import type { Server } from 'bun';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import Package from '../../package.json' with { type: 'json' };
import { hub } from '../application.js';
import { at, nodeACheckout, nodeReporter, writeCheckout } from '../apply/fixture.js';
import { behindStore } from '../database/behind.js';
import { nodeCredentials } from '../database/credentials.js';
import { openDatabase } from '../database/open.js';
import { runStore } from '../database/runs.js';

// `handspike-hub node apply`: the Hub's database and a fake Agent on the loopback that accepts a
// push and then, as its reports would, ends the run with the status the test names.

let database = '';
let server: Server<undefined> | undefined;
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
  server = Bun.serve({
    fetch: async (request) => {
      if (request.method === 'GET') {
        // The status of a current Agent that can take a sudo password.
        return Response.json({
          instance: '0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d',
          node: 'node-a',
          program: 'agent',
          sudo: true,
          version: Package.version,
        });
      }
      const body = (await request.json()) as { run: string; sudoPassword?: string };
      passwords.push(body.sudoPassword);
      pushes += 1;
      if (finish !== 'nothing') {
        setTimeout(() => endRun(body.run), 30);
      }
      return Response.json(
        {
          entry: { digest: 'c'.repeat(64), log: reporter.log, sequence: 1000 },
          outcome: 'accepted',
          run: body.run,
        },
        { status: 202 },
      );
    },
    hostname: '127.0.0.1',
    port: 0,
  });
  const opened = openDatabase(database);
  nodeCredentials(opened).pair(nodeA, at(0), `http://127.0.0.1:${server.port}`);
  reporter = nodeReporter(opened, nodeA);
  reporter.report({ version: Package.version });
  opened.close();
});

afterEach(async () => {
  await server?.stop(true);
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

const apply = (checkout: string, ...more: string[]) =>
  run(['node', 'apply', 'node-a', '--fleet', checkout, ...more]);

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
  const { code, mock } = await run(
    ['node', 'apply', 'node-a', '--fleet', nodeACheckout({ '.zshrc': 'a\n' })],
    { terminal: { columns: 80, keys: [`n${key.enter}`], rows: 24 } },
  );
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
  const { code, mock } = await run([
    'node',
    'apply',
    'node-b',
    '--fleet',
    nodeACheckout(),
    '--yes',
  ]);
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

test('without --fleet it fails naming the option', async () => {
  const { code, mock } = await run(['node', 'apply', 'node-a', '--yes']);
  expect(code).not.toBe(0);
  expect(mock.stderr.text).toContain('--fleet');
});

test('an abort while following stops the follower and leaves the run going', async () => {
  finish = 'nothing';
  const mock = mockProcess({
    argv: ['node', 'apply', 'node-a', '--fleet', nodeACheckout({ '.zshrc': 'a\n' }), '--yes'],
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
    formulas: [{ name: 'scripts.step', version: 1 }],
    version: Package.version,
  });
  opened.close();
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
    'layers/base/scripts.yaml': "one: {check: 'true', apply: 'true', elevation: root}",
  });
  const args = ['node-a', '--fleet', checkout, '--database', database];
  const preview = await run(['node', 'plan', ...args], { env: {} });
  const { code, mock } = await run(['node', 'apply', ...args, '--yes'], { env: {} });
  expect(code).toBe(80);
  for (const response of [preview.mock, mock]) {
    expect(response.stderr.text).toContain(`--database '${database}'`);
  }
  expect(mock.stderr.text).toContain('handspike-hub node apply node-a --fleet');
  expect(mock.stderr.text).toContain('--sudo-stdin --yes');
  expect(behind()?.needsSudo).toBe(true);
  expect(pushes).toBe(0);
});

test('an ordinary digest cannot authorize a push even with --yes', async () => {
  const checkout = nodeACheckout({ '.zshrc': 'one' });
  const ordinary = await run(['node', 'plan', 'node-a', '--fleet', checkout]);
  const { digest } = JSON.parse(ordinary.mock.stdout.text);
  const result = await run(
    ['node', 'apply', 'node-a', '--fleet', checkout, '--yes', '--sudo-stdin', '--digest', digest],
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
        formulas: [{ name: 'scripts.step', version: 1 }],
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

// The one-run sudo password through `node apply --sudo-stdin` (HSPK-68): it reaches the Agent's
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
    const checkout = nodeACheckout({ '.zshrc': 'one' });
    const { code, mock } = await run(
      ['node', 'apply', 'node-a', '--fleet', checkout, '--yes', '--sudo-stdin'],
      { stdin: `${password}\n` },
    );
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
    expect(scan.scanned).toEqual(expect.arrayContaining(['backup.db', 'hub.db']));
    expect(scan.holding).toEqual([]);
    expect(textsHolding([mock.stdout.text, mock.stderr.text], password)).toEqual([]);
  },
);
