import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { programHost } from '../executor/contract-suite.js';
import type { Executor } from '../executor/executor.js';
import { localExecutor } from '../executor/local.js';
import { openRemoteExecutor } from '../executor/remote/client.js';
import { memoryChannel } from '../executor/remote/memory.js';
import { serveExecutor } from '../executor/remote/server.js';
import { scriptedExecutor } from '../executor/scripted.js';
import { discoveryExecutor } from '../executor/sudo.js';
import { hostSchema } from '../fleet/schema.js';
import { recheck } from '../formula/drift.js';
import type { Kept, KeptThing } from '../formula/drift.js';
import { operation } from '../formula/formula.js';
import { runOperations } from '../formula/run.js';
import { compose } from '../layers/compose.js';
import { scriptInputs, scriptDefaults } from '../layers/scripts.js';
import { planRun } from '../plan/run.js';
import { scriptsPlanner } from '../plan/scripts.js';
import { builtInFormulas } from './index.js';
import { scriptDigest, scriptMove, scriptStep } from './scripts.js';

function fixture() {
  const home = makeScratchDirectory('script-home');
  const executor = localExecutor(programHost(home), new AbortController().signal);
  const kept = new Map<string, Kept>();
  const run = async (steps: object[], through: Executor = executor) =>
    runOperations(
      {
        formulas: builtInFormulas,
        executor: through,
        backupDir: join(home, 'backup'),
        secrets: [],
        starting: async () => {},
        ended(result, _index, entry) {
          kept.set(result.id, entry);
        },
      },
      steps.map((step) =>
        operation(scriptStep, scriptInputs.parse({ ...scriptDefaults, ...step })),
      ),
    );
  // Runs the steps as the planner orders them, from a Fleet checkout that declares them.
  const runPlanned = async (steps: Record<string, object>, through: Executor = executor) => {
    const repo = makeScratchDirectory('script-fleet');
    mkdirSync(join(repo, 'layers', 'base'), { recursive: true });
    writeFileSync(join(repo, 'layers', 'base', 'scripts.yaml'), JSON.stringify(steps));
    const composed = await compose(repo, hostSchema.parse({ name: 'node-a', os: 'debian' }));
    const ops = planRun(await scriptsPlanner.plan(composed, new Map(), home));
    const results = await runOperations(
      {
        formulas: builtInFormulas,
        executor: through,
        backupDir: join(home, 'backup'),
        secrets: [],
        starting: async () => {},
        ended(result, _index, entry) {
          kept.set(result.id, entry);
        },
      },
      ops,
    );
    return Object.fromEntries(results.map(({ id, status, detail }) => [id, { status, detail }]));
  };
  return { home, run, runPlanned, kept, executor };
}

test('a non-login Bash check and change run at home with only declared inputs and the Agent PATH, then ~/.local/bin', async () => {
  const { home, run } = fixture();
  writeFileSync(join(home, '.bash_profile'), 'exit 20');
  writeFileSync(join(home, '.bashrc'), 'exit 21');
  const verify = `[[ "$PWD" = "$HOME" && "$PATH" = "/usr/bin:/bin:$HOME/.local/bin" && -z "$KEEP" ]] || exit 9
shopt -q login_shell && exit 10
[[ "$VALUE" = '$(exit 1)' ]] || exit 11`;
  const step = {
    name: 'file',
    inputs: { VALUE: '$(exit 1)' },
    check: `${verify}
test -d "$HANDSPIKE_OUTPUTS" || exit 8
test -f done`,
    apply: `${verify}
test -z "$HANDSPIKE_OUTPUTS" || exit 8
echo yes >> done`,
  };
  expect(await run([step])).toMatchObject([{ status: 'completed' }]);
  expect(await run([step])).toMatchObject([{ status: 'completed', detail: 'already holds' }]);
  expect(readFileSync(join(home, 'done'), 'utf8')).toBe('yes\n');
  expect(readdirSync(home).toSorted()).toEqual(['.bash_profile', '.bashrc', 'done']);
});

test.each([
  ['present', 0, 'completed', false],
  ['present', 1, 'completed', true],
  ['present', 2, 'completed', true],
  ['present', 3, 'failed', false],
  ['absent', 0, 'completed', true],
  ['absent', 1, 'completed', false],
  ['absent', 2, 'completed', true],
  ['absent', 3, 'failed', false],
] as const)('state %s, check exit %i', async (state, code, status, changed) => {
  const { run, home, kept } = fixture();
  const step = {
    name: 'tool',
    state,
    check: `if test -e changed; then exit ${state === 'absent' ? 1 : 0}; fi; exit ${code}`,
    apply: 'echo apply > changed',
    down: 'echo down > changed',
  };
  expect(await run([step])).toMatchObject([{ status }]);
  expect(existsSync(join(home, 'changed'))).toBe(changed);
  if (changed) {
    expect(readFileSync(join(home, 'changed'), 'utf8').trim()).toBe(
      state === 'present' ? 'apply' : 'down',
    );
  }
  expect(kept.get('scripts.step:tool')?.kind).toBe(
    status === 'failed' ? 'none' : state === 'present' ? 'record' : 'retire',
  );
});

test.each([
  { check: 'echo bad > started; if', detail: /syntax/u },
  { check: 'kill -TERM $$', detail: /exited 125/u },
  { check: 'exit 2', detail: /still fails/u },
  { check: 'exit 0', state: 'absent', down: ':', detail: /still fails/u },
  { check: 'exit 2', apply: 'exit 5', detail: /apply.*5/u },
  { check: 'exit 2', apply: 'echo bad > started; if', detail: /syntax/u },
])('a failed step leaves no new record ($check, $detail)', async ({ detail, ...options }) => {
  const { run, home, kept } = fixture();
  const step = { name: 'tool', apply: ':', ...options };
  const [result] = await run([step]);
  expect(result).toMatchObject({ status: 'failed', detail: expect.stringMatching(detail) });
  expect(kept.get('scripts.step:tool')).toEqual({ kind: 'none' });
  expect(existsSync(join(home, 'started'))).toBe(false);
  expect(readdirSync(home)).toEqual([]);
});

test('a failed launch fails the step and cleans up the output folder', async () => {
  const { run, home } = fixture();
  const stopped = scriptedExecutor(home);
  const result = await run([{ name: 'tool', check: 'exit 1', apply: 'touch started' }], stopped);
  expect(result).toMatchObject([
    { status: 'failed', detail: expect.stringContaining('could not start Bash') },
  ]);
  expect(readdirSync(home)).toEqual([]);
});

test.each(['check', 'apply', 'down'] as const)(
  'a %s timeout stops the whole Bash job and fails only that step',
  async (action) => {
    const { run, home } = fixture();
    const script = {
      name: 'slow',
      state: action === 'down' ? 'absent' : 'present',
      check: 'exit 2',
      apply: ':',
      checkTimeoutSeconds: 1,
      changeTimeoutSeconds: 1,
      // Well past the limit, so that a busy machine can stop the job late and still stop it in time.
      [action]: `trap '' TERM; (sleep 3; touch leaked); exit 0`,
    };
    const started = Date.now();
    const results = await run([script, { name: 'ok', check: ':', apply: 'exit 3' }]);
    expect(results).toMatchObject([
      { status: 'failed', detail: expect.stringMatching(/time/u) },
      { status: 'completed' },
    ]);
    await Bun.sleep(started + 3600 - Date.now());
    expect(readdirSync(home)).toEqual([]);
  },
  10_000,
);

const producer = {
  name: 'version',
  check: `if ! test -f file; then echo stale > "$HANDSPIKE_OUTPUTS/location"; exit 1; fi
cat file > "$HANDSPIKE_OUTPUTS/location"
echo misleading`,
  apply: 'echo changed >> file',
  outputs: ['location'],
};
const consumer = {
  name: 'copy',
  inputs: { SOURCE: { step: 'version', output: 'location' } },
  check: 'test -f view || exit 1; cmp file view >/dev/null || exit 2',
  apply: 'printf "%s" "$SOURCE" > view',
};

test('only fresh files from a successful check reach consumers, including a final newline', async () => {
  const { run, home, kept } = fixture();
  const first = await run([producer, consumer]);
  expect(first).toMatchObject([{ status: 'completed' }, { status: 'completed' }]);
  expect(readFileSync(join(home, 'view'), 'utf8')).toBe('changed\n');
  writeFileSync(join(home, 'file'), 'a fresh\nvalue\n');
  const next = await run([producer, consumer]);
  expect(next).toMatchObject([
    { status: 'completed', detail: 'already holds' },
    { status: 'completed' },
  ]);
  expect(readFileSync(join(home, 'view'), 'utf8')).toBe('a fresh\nvalue\n');
  expect(JSON.stringify([next, [...kept]])).not.toContain('fresh');
  expect(readdirSync(home).toSorted()).toEqual(['file', 'view']);
});

test('a missing output fails the consumer before its check, even after an earlier probe wrote one', async () => {
  const { run, home } = fixture();
  const result = await run([
    {
      ...producer,
      check: 'test -f file && exit 0; echo stale > "$HANDSPIKE_OUTPUTS/location"; exit 1',
    },
    { ...consumer, check: 'touch started' },
  ]);
  expect(result).toMatchObject([
    { status: 'completed' },
    { status: 'failed', detail: expect.stringContaining('location') },
  ]);
  expect(readdirSync(home)).toEqual(['file']);
});

test.each([0, 2])(
  'a down consumes its own outputs from exit %i and the declared inputs',
  async (code) => {
    const { run, home } = fixture();
    writeFileSync(join(home, 'file'), 'present');
    const result = await run([
      {
        name: 'tool',
        state: 'absent',
        outputs: ['location'],
        inputs: { EXPECTED: 'file' },
        check: `test -f file || exit 1; printf file > "$HANDSPIKE_OUTPUTS/location"; exit ${code}`,
        down: 'test "$location" = "$EXPECTED" && mv "$location" saved',
      },
    ]);
    expect(result).toMatchObject([{ status: 'completed' }]);
    expect(readdirSync(home)).toEqual(['saved']);
  },
);

test('down cannot consume missing values and a symlink is not a text output', async () => {
  const { run, home } = fixture();
  const step = {
    name: 'tool',
    state: 'absent',
    outputs: ['location'],
    check: 'exit 2',
    down: 'touch started',
  };
  expect(await run([step])).toMatchObject([
    { status: 'failed', detail: expect.stringContaining('location') },
  ]);
  expect(
    await run([{ ...step, check: 'ln -s "$HOME/file" "$HANDSPIKE_OUTPUTS/location"' }]),
  ).toMatchObject([{ status: 'failed' }]);
  expect(readdirSync(home)).toEqual([]);
});

test('drift rechecks in dependency order from stored checks, skips blocked consumers and exposes no values', async () => {
  const { run, home, kept, executor } = fixture();
  await run([
    producer,
    {
      ...consumer,
      check: 'test -f view || exit 1; test "$(printf "%s" "$SOURCE")" = "$(cat view)" || exit 2',
    },
  ]);
  const rows: KeptThing[] = [...kept]
    .toReversed()
    .flatMap(([thing, value]) => (value.kind === 'record' ? [{ thing, ...value }] : []));
  expect(rows.map((row) => row.thing)).toEqual(['scripts.step:copy', 'scripts.step:version']);
  expect(JSON.stringify(rows)).not.toContain('>> file');
  const check = async () => recheck(builtInFormulas, executor, rows, { detailLength: 512 });
  expect((await check()).map((r) => r.outcome)).toEqual(['holds', 'holds']);
  writeFileSync(join(home, 'file'), 'unique-new-value');
  const drift = await check();
  expect(drift.map((r) => r.outcome)).toEqual(['drifted', 'holds']);
  expect(JSON.stringify(drift)).not.toContain('unique-new-value');
  await executor.unlink(join(home, 'file'));
  const missing = await check();
  expect(missing.map((r) => r.outcome)).toEqual(['unchecked', 'drifted']);
});

test('remote transport gives Bash the far account environment, private files, cancellation and cleanup', async () => {
  const { run, home } = fixture();
  const { channel, server } = memoryChannel();
  const served = (async () => {
    try {
      await serveExecutor({
        executor: (signal) => localExecutor(programHost(home), signal),
        input: server.input,
        send: server.send,
        version: '1.0.0',
      });
    } finally {
      server.end();
    }
  })();
  const session = await openRemoteExecutor(channel, '1.0.0');
  try {
    const result = await run(
      [
        { ...producer, check: `test -z "$KEEP" || exit 5; ${producer.check}` },
        consumer,
        { name: 'slow', check: 'sleep 3', apply: ':', checkTimeoutSeconds: 1 },
      ],
      session.executor,
    );
    expect(result).toMatchObject([
      { status: 'completed' },
      { status: 'completed' },
      { status: 'failed', detail: expect.stringMatching(/timed out/u) },
    ]);
    expect(readdirSync(home).toSorted()).toEqual(['file', 'view']);
  } finally {
    await session.close();
    await served;
  }
}, 5000);

test('an empty text output is supplied as an empty input', async () => {
  const { run } = fixture();
  const results = await run([
    { ...producer, check: ': > "$HANDSPIKE_OUTPUTS/location"' },
    { ...consumer, check: `[[ "\${SOURCE+set}" = set && -z "$SOURCE" ]] || exit 3` },
  ]);
  expect(results.map((result) => result.status)).toEqual(['completed', 'completed']);
});

test('an askpass request overrides a normal check exit, leaves unrelated work running', async () => {
  const { run, home, executor } = fixture();
  const steps = [
    {
      name: 'setup',
      check: '"$SUDO_ASKPASS" || :; exit 0',
      apply: 'touch changed',
      outputs: ['TOKEN'],
    },
    { name: 'other', check: 'true', apply: 'true' },
  ];
  const results = await run(steps, discoveryExecutor(executor));
  expect(results).toMatchObject([
    { status: 'failed', reason: 'needs-sudo' },
    { status: 'completed' },
  ]);
  expect(readdirSync(home)).toEqual([]);
});

test.each(['root', 'user'] as const)(
  'root changes keep the %s account for both probes and monitoring',
  async (account) => {
    const { run, home, executor, kept } = fixture();
    let elevated = 0;
    const authorized = {
      ...executor,
      sudoAuthorized: true,
      run: async (program, args, options) => {
        if (program !== '/usr/bin/sudo') {
          return executor.run(program, args, options);
        }
        elevated += 1;
        expect(args.slice(0, 6)).toEqual(['-k', '-A', '-u', 'root', '--', '/bin/bash']);
        return executor.run('/bin/bash', args.slice(6), options);
      },
    } satisfies Executor;
    const step = {
      name: 'setup',
      check: 'test "$X" = "v" || exit 3; test -e done',
      inputs: { X: 'v' },
      apply: 'touch done',
      elevation: 'root',
      ...(account === 'user' ? { checkAs: 'user' } : {}),
    };
    expect(await run([step], authorized)).toMatchObject([{ status: 'completed' }]);
    expect(elevated).toBe(account === 'root' ? 6 : 2);
    const row = kept.get('scripts.step:setup');
    if (row?.kind !== 'record') {
      throw new Error('no check');
    }
    if (account === 'root') {
      expect(row.recorded).toMatchObject({ account });
    } else {
      expect(row.recorded).not.toHaveProperty('account');
    }
    const [checked] = await recheck(
      builtInFormulas,
      executor,
      [{ ...row, thing: 'scripts.step:setup' }],
      { detailLength: 128 },
    );
    expect(checked?.outcome).toBe(account === 'root' ? 'unchecked' : 'holds');
    expect(readdirSync(home)).toEqual(['done']);
  },
);

test('an ordinary check keeps a record in the version 1 shape for rollback', async () => {
  const { run, kept } = fixture();
  await run([{ name: 'ordinary', check: 'true', apply: 'exit 4' }]);
  const row = kept.get('scripts.step:ordinary');
  expect(row).toMatchObject({
    kind: 'record',
    formulaVersion: 2,
    recorded: { name: 'ordinary', check: 'true' },
  });
  expect(row).not.toHaveProperty('recorded.account');
});

const permissionStep = {
  name: 'refresh',
  check: 'exit 0',
  apply: 'exit 4',
  passwordlessSudo: [{ command: '/usr/bin/example', args: ['reload', 'private argument'] }],
};
const matchingRule = `Sudoers entry: /etc/sudoers
    RunAsUsers: root
    Options: !authenticate
    Commands:
\t/usr/bin/example reload private argument
    Matched: /usr/bin/example reload private argument
`;

test.each([
  [1, '', '', /denied/u],
  [1, '', 'sudo: a password is required', /could not verify/u],
  [0, matchingRule.replace('!authenticate', 'authenticate'), '', /requires a password/u],
  [
    0,
    matchingRule.replace('Matched: /usr/bin/example', 'Matched: /usr/bin/other'),
    '',
    /could not verify/u,
  ],
  [
    0,
    matchingRule + matchingRule.replace('!authenticate', 'authenticate'),
    '',
    /could not verify/u,
  ],
  [
    0,
    matchingRule.replace('    Commands:', '    Options: authenticate\n    Commands:'),
    '',
    /could not verify/u,
  ],
  [0, 'private diagnostic', '', /could not verify/u],
  [127, '', 'private diagnostic', /could not verify/u],
] as const)(
  'rechecks standing sudo before any Bash even with authorization (%i %s %s)',
  async (code, stdout, stderr, expected) => {
    const { run, home } = fixture();
    const executor = scriptedExecutor(home, {
      '/usr/bin/sudo': (args) =>
        args.includes('-V')
          ? { code: 0, stdout: 'Sudo version 1.9.16p2\n', stderr: '' }
          : { code, stdout, stderr },
    });
    const [result] = await run([permissionStep], { ...executor, sudoAuthorized: true });
    expect(result).toMatchObject({
      id: 'scripts.step:refresh',
      status: 'failed',
      detail: expect.stringMatching(expected),
    });
    expect(result?.detail).toMatch(/passwordless sudo.*#1.*Check.*policy/u);
    expect(JSON.stringify(result)).not.toContain('private');
    expect(executor.calls.filter((args) => !args.includes('-V'))).toEqual([
      [
        '/usr/bin/sudo',
        '-k',
        '-n',
        '-ll',
        '-u',
        'root',
        '--',
        '/usr/bin/example',
        'reload',
        'private argument',
      ],
    ]);
  },
);

test('a matched NOPASSWD rule only permits the script to start, and is never itself executed', async () => {
  const { run, home } = fixture();
  const executor = scriptedExecutor(home, {
    '/usr/bin/sudo': () => ({ code: 0, stdout: matchingRule, stderr: '' }),
    '/bin/bash': () => ({ code: 0, stdout: '', stderr: '' }),
  });
  expect(await run([permissionStep], executor)).toMatchObject([{ status: 'completed' }]);
  expect(executor.calls.map(([program]) => program)).toEqual([
    '/usr/bin/sudo',
    '/bin/bash',
    '/bin/bash',
  ]);
});

test('a permission withdrawn during the check prevents the change', async () => {
  const { run, home } = fixture();
  let probes = 0;
  const executor = scriptedExecutor(home, {
    '/usr/bin/sudo': () => ({
      code: 0,
      stdout: ++probes === 1 ? matchingRule : matchingRule.replace('!authenticate', 'authenticate'),
      stderr: '',
    }),
    '/bin/bash': (args) => ({ code: args.includes('-n') ? 0 : 1, stdout: '', stderr: '' }),
  });
  expect(await run([permissionStep], executor)).toMatchObject([
    { status: 'failed', detail: expect.stringContaining('requires a password') },
  ]);
  expect(executor.calls.flat()).not.toContain('exit 4');
});

test('a dynamic failure gives a next step without guessing that an exit means sudo or printing output', async () => {
  const { run } = fixture();
  const [result] = await run([
    { name: 'dynamic', check: 'exit 1', apply: 'echo private >&2; exit 17' },
  ]);
  expect(result?.detail).toMatch(/apply exited 17.*Check.*scripts.yaml.*policy/u);
  expect(result?.detail).not.toContain('private');
  expect(result?.reason).toBeUndefined();
});

// Each Bash body appends what it did to `log` in the home folder.
const folder = (down = 'echo "down folder" >> log; rm -r folder') => ({
  state: 'absent',
  outputs: ['path'],
  check: `echo "check folder $HANDSPIKE_STATE" >> log
printf %s "$HOME/folder" > "$HANDSPIKE_OUTPUTS/path"
test -d folder || exit 1`,
  down,
});
const record = (
  down = 'test -d "$FOLDER" && echo "down record" >> log && rm "$FOLDER/record"',
) => ({
  state: 'absent',
  inputs: { FOLDER: { step: 'folder', output: 'path' } },
  check: 'echo "check record" >> log; test -f "$FOLDER/record" || exit 1',
  down,
});
const log = (home: string) => readFileSync(join(home, 'log'), 'utf8').trim().split('\n');

test('an absent consumer runs its down with its absent producer still there, and the producer goes last', async () => {
  const { home, runPlanned, kept } = fixture();
  mkdirSync(join(home, 'folder'));
  writeFileSync(join(home, 'folder', 'record'), '');
  expect(await runPlanned({ folder: folder(), record: record() })).toEqual({
    'scripts.outputs:folder': { status: 'completed', detail: 'read the outputs of folder' },
    'scripts.step:record': { status: 'completed', detail: 'down exited 0' },
    'scripts.step:folder': { status: 'completed', detail: 'down exited 0' },
  });
  expect(log(home)).toEqual([
    'check folder absent',
    'check record',
    'down record',
    'check record',
    'check folder absent',
    'down folder',
    'check folder absent',
  ]);
  expect(readdirSync(home)).toEqual(['log']);
  expect(kept.get('scripts.outputs:folder')).toEqual({ kind: 'none' });
  expect(kept.get('scripts.step:record')).toEqual({ kind: 'retire' });
  expect(kept.get('scripts.step:folder')).toEqual({ kind: 'retire' });
});

test('a failed consumer down leaves its producer in place and skips the producer’s down', async () => {
  const { home, runPlanned } = fixture();
  mkdirSync(join(home, 'folder'));
  writeFileSync(join(home, 'folder', 'record'), '');
  expect(await runPlanned({ folder: folder(), record: record('exit 5') })).toMatchObject({
    'scripts.outputs:folder': { status: 'completed' },
    'scripts.step:record': { status: 'failed', detail: expect.stringContaining('down exited 5') },
    'scripts.step:folder': { status: 'skipped' },
  });
  expect(existsSync(join(home, 'folder', 'record'))).toBe(true);
  expect(log(home)).not.toContain('down folder');
});

test('a consumer whose producer is already absent completes without its Bash and names the producer', async () => {
  const { home, runPlanned, kept } = fixture();
  expect(await runPlanned({ folder: folder(), record: record() })).toEqual({
    'scripts.outputs:folder': { status: 'completed', detail: 'folder is already absent' },
    'scripts.step:record': {
      status: 'completed',
      detail: 'already holds: its producer folder is absent',
    },
    'scripts.step:folder': { status: 'completed', detail: 'already holds' },
  });
  expect(log(home)).toEqual(['check folder absent', 'check folder absent']);
  expect(kept.get('scripts.step:record')).toEqual({ kind: 'retire' });
});

// Three absent steps, a -> b -> c, each a file named for it whose path is its output. A down
// fails unless its producer's file is still there.
const chained = (name: string, from?: string) => ({
  state: 'absent',
  outputs: ['path'],
  ...(from === undefined ? {} : { inputs: { SOURCE: { step: from, output: 'path' } } }),
  check: `echo "check ${name}" >> log
printf %s "$HOME/${name}" > "$HANDSPIKE_OUTPUTS/path"
test -e ${name} || exit 1`,
  down: `${from === undefined ? '' : 'test -e "$SOURCE" || exit 7; '}echo "down ${name}" >> log; rm ${name}`,
});
const chain = { a: chained('a'), b: chained('b', 'a'), c: chained('c', 'b') };

test('in a chain of absent steps whose first is gone, each later step completes without Bash, naming its own producer', async () => {
  const { home, runPlanned } = fixture();
  expect(await runPlanned(chain)).toEqual({
    'scripts.outputs:a': { status: 'completed', detail: 'a is already absent' },
    'scripts.outputs:b': {
      status: 'completed',
      detail: 'already holds: its producer a is absent',
    },
    'scripts.step:c': { status: 'completed', detail: 'already holds: its producer b is absent' },
    'scripts.step:b': { status: 'completed', detail: 'already holds: its producer a is absent' },
    'scripts.step:a': { status: 'completed', detail: 'already holds' },
  });
  expect(log(home)).toEqual(['check a', 'check a']);
});

test('in a chain of absent steps the downs run from the last consumer back to the first producer', async () => {
  const { home, runPlanned } = fixture();
  for (const name of ['a', 'b', 'c']) {
    writeFileSync(join(home, name), '');
  }
  const results = await runPlanned(chain);
  expect(Object.values(results).map(({ status }) => status)).toEqual(Array(5).fill('completed'));
  expect(log(home).filter((line) => line.startsWith('down'))).toEqual([
    'down c',
    'down b',
    'down a',
  ]);
});

test('the read of an elevated producer needs authorization, and its consumer and the producer wait', async () => {
  const { home, runPlanned } = fixture();
  mkdirSync(join(home, 'folder'));
  expect(
    await runPlanned({ folder: { ...folder(), elevation: 'sudo' }, record: record() }),
  ).toMatchObject({
    'scripts.outputs:folder': { status: 'failed' },
    'scripts.step:record': { status: 'skipped' },
    'scripts.step:folder': { status: 'skipped' },
  });
  expect(existsSync(join(home, 'log'))).toBe(false);
});

test('HANDSPIKE_STATE gives each check, apply and down the declared state, and a drift check present', async () => {
  const { home, run, kept, executor } = fixture();
  const step = {
    name: 'mark',
    check: 'echo "check $HANDSPIKE_STATE" >> log; test -e mark',
    apply: 'echo "apply $HANDSPIKE_STATE" >> log; touch mark',
    down: 'echo "down $HANDSPIKE_STATE" >> log; rm mark',
  };
  await run([step]);
  const row = kept.get('scripts.step:mark');
  if (row?.kind !== 'record') {
    throw new Error('no check');
  }
  await recheck(builtInFormulas, executor, [{ ...row, thing: 'scripts.step:mark' }], {
    detailLength: 128,
  });
  await run([{ ...step, state: 'absent' }]);
  expect(log(home)).toEqual([
    'check present',
    'apply present',
    'check present',
    'check present',
    'check absent',
    'down absent',
    'check absent',
  ]);
});

test('a root check, apply and down get HANDSPIKE_STATE through the elevated launcher', async () => {
  const { home, run, executor } = fixture();
  const authorized = {
    ...executor,
    sudoAuthorized: true,
    run: async (program, args, options) =>
      program === '/usr/bin/sudo'
        ? executor.run('/bin/bash', args.slice(6), options)
        : executor.run(program, args, options),
  } satisfies Executor;
  const step = {
    name: 'mark',
    elevation: 'root',
    check: 'echo "check $HANDSPIKE_STATE" >> log; test -e mark',
    apply: 'echo "apply $HANDSPIKE_STATE" >> log; touch mark',
    down: 'echo "down $HANDSPIKE_STATE" >> log; rm mark',
  };
  expect(await run([step], authorized)).toMatchObject([{ status: 'completed' }]);
  expect(await run([{ ...step, state: 'absent' }], authorized)).toMatchObject([
    { status: 'completed' },
  ]);
  expect(log(home)).toEqual([
    'check present',
    'apply present',
    'check present',
    'check absent',
    'down absent',
    'check absent',
  ]);
});

const everything = `User user may run the following commands on node-a:

Sudoers entry: /etc/sudoers.d/user
    RunAsUsers: ALL
    Options: !authenticate
    Commands:
\tALL
`;

// A Node whose sudo rules answer `listing` and let the account run anything without a password.
function passwordless(executor: Executor, listing: () => string = () => everything) {
  const elevated: (readonly string[])[] = [];
  const through = {
    ...executor,
    run: async (program, args, options) => {
      if (program !== '/usr/bin/sudo') {
        return executor.run(program, args, options);
      }
      if (args.includes('-ll')) {
        return { code: 0, stderr: '', stdout: listing() };
      }
      elevated.push(args);
      return executor.run('/bin/bash', args.slice(6), options);
    },
  } satisfies Executor;
  return { elevated, through };
}
const rootStep = {
  name: 'mark',
  elevation: 'root',
  check: 'echo check >> log; test -e mark',
  apply: 'echo apply >> log; touch mark',
};

test('full passwordless sudo runs a root step without a password and checks it for drift', async () => {
  const { home, run, kept, executor } = fixture();
  const { elevated, through } = passwordless(executor);
  expect(await run([rootStep], discoveryExecutor(through))).toMatchObject([
    { status: 'completed' },
  ]);
  expect(log(home)).toEqual(['check', 'apply', 'check']);
  expect(elevated.length).toBeGreaterThan(0);
  const row = kept.get('scripts.step:mark');
  if (row?.kind !== 'record') {
    throw new Error('no check');
  }
  const outcome = async (from: Executor) =>
    (
      await recheck(
        builtInFormulas,
        discoveryExecutor(from),
        [{ ...row, thing: 'scripts.step:mark' }],
        { detailLength: 128 },
      )
    )[0]?.outcome;
  expect(await outcome(through)).toBe('holds');
  rmSync(join(home, 'mark'));
  expect(await outcome(through)).toBe('drifted');
  const { through: revoked } = passwordless(executor, () => everything.replace('!auth', 'auth'));
  expect(await outcome(revoked)).toBe('unchecked');
});

test.each(['sudo', 'root'])(
  'a rule removed before a %s step runs fails it as needing sudo before any Bash',
  async (elevation) => {
    const { home, run, executor } = fixture();
    const { through } = passwordless(executor, () => everything.replace('!auth', 'auth'));
    expect(await run([{ ...rootStep, elevation }], discoveryExecutor(through))).toMatchObject([
      { status: 'failed', reason: 'needs-sudo' },
    ]);
    expect(existsSync(join(home, 'log'))).toBe(false);
  },
);

test.each(['sudo', 'root'])(
  'a rule removed during the check of a %s step prevents the change',
  async (elevation) => {
    const { home, run, executor } = fixture();
    const { through } = passwordless(executor, () =>
      existsSync(join(home, 'log')) ? everything.replace('!auth', 'auth') : everything,
    );
    expect(await run([{ ...rootStep, elevation }], discoveryExecutor(through))).toMatchObject([
      { status: 'failed', reason: 'needs-sudo' },
    ]);
    expect(log(home)).toEqual(['check']);
  },
);

test('allowed commands release only an elevation: sudo step that lists them', async () => {
  const { run, executor } = fixture();
  const { through } = passwordless(executor, () => matchingRule);
  const listed = { ...permissionStep, check: 'test -e done', apply: 'touch done' };
  expect(
    await run(
      [
        { ...listed, elevation: 'sudo' },
        { ...listed, elevation: 'root', name: 'whole' },
        { ...listed, elevation: 'sudo', name: 'unlisted', passwordlessSudo: undefined },
      ],
      discoveryExecutor(through),
    ),
  ).toMatchObject([
    { status: 'completed' },
    { status: 'failed', reason: 'needs-sudo' },
    { status: 'failed', reason: 'needs-sudo' },
  ]);
});

test('a move keeps the step’s check under its new name without running it, and only as planned', async () => {
  const home = makeScratchDirectory('script-move');
  const executor = localExecutor(programHost(home), new AbortController().signal);
  // The check and apply would leave a trace if either ran.
  const declared = (name: string) =>
    scriptInputs.parse({
      ...scriptDefaults,
      name,
      check: 'echo check >> "$HOME/ran"; exit 1',
      apply: 'echo apply >> "$HOME/ran"',
    });
  const old = declared('api.source.clone');
  const step = declared('api.project.source.clone');
  const oldThing = 'scripts.step:api.source.clone';
  const recorded = scriptStep.drift !== 'none' && scriptStep.drift?.record(old, 0, home);
  const move = (digest: string) => ({ from: { name: old.name, digest }, step });
  const runMove = async (previous: ReadonlyMap<string, KeptThing>, digest: string) => {
    const kept: Kept[] = [];
    const [result] = await runOperations(
      {
        formulas: builtInFormulas,
        executor,
        backupDir: join(home, 'backup'),
        previous,
        secrets: [],
        starting: async () => {},
        ended(_result, _index, entry) {
          kept.push(entry);
        },
      },
      [operation(scriptMove, move(digest))],
    );
    return { kept, result };
  };
  const keptOld = new Map([
    [oldThing, { formula: 'scripts.step', formulaVersion: 2, recorded, thing: oldThing }],
  ]);
  const moved = await runMove(keptOld, scriptDigest(old));
  expect(moved.result).toMatchObject({
    detail: 'kept the check of api.source.clone as api.project.source.clone',
    id: 'scripts.move:["api.source.clone","api.project.source.clone"]',
    operation: 'move the kept check of api.source.clone to api.project.source.clone',
    status: 'completed',
  });
  expect(moved.kept).toEqual([
    {
      formula: 'scripts.step',
      formulaVersion: 2,
      from: oldThing,
      kind: 'move',
      recorded: { ...(recorded as object), digest: scriptDigest(step), name: step.name },
      to: 'scripts.step:api.project.source.clone',
    },
  ]);
  expect(existsSync(join(home, 'ran'))).toBe(false);
  // A check kept with another digest, or none at all, is not the one the Hub planned to move.
  for (const [previous, digest] of [
    [keptOld, scriptDigest(step)],
    [new Map<string, KeptThing>(), scriptDigest(old)],
  ] as const) {
    const refused = await runMove(previous, digest);
    expect(refused.result).toMatchObject({ status: 'failed' });
    expect(refused.result?.detail).toContain(
      'the Agent keeps no check of api.source.clone as planned, so there is nothing to move',
    );
    expect(refused.kept).toEqual([{ kind: 'none' }]);
  }
  expect(existsSync(join(home, 'ran'))).toBe(false);
});
