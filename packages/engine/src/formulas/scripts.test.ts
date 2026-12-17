import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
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
import { recheck } from '../formula/drift.js';
import type { Kept, KeptThing } from '../formula/drift.js';
import { operation } from '../formula/formula.js';
import { runOperations } from '../formula/run.js';
import { scriptInputs, scriptDefaults } from '../layers/scripts.js';
import { builtInFormulas } from './index.js';
import { scriptStep } from './scripts.js';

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
  return { home, run, kept, executor };
}

test('a non-login Bash check and change run at home with only declared inputs and the Agent PATH', async () => {
  const { home, run } = fixture();
  writeFileSync(join(home, '.bash_profile'), 'exit 20');
  writeFileSync(join(home, '.bashrc'), 'exit 21');
  const verify = `[[ "$PWD" = "$HOME" && "$PATH" = '/usr/bin:/bin' && -z "$KEEP" ]] || exit 9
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
  { check: 'kill -TERM $$', detail: /143/u },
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
      [action]: `trap '' TERM; (sleep 1.4; touch leaked); exit 0`,
    };
    const results = await run([script, { name: 'ok', check: ':', apply: 'exit 3' }]);
    expect(results).toMatchObject([
      { status: 'failed', detail: expect.stringMatching(/time/u) },
      { status: 'completed' },
    ]);
    await Bun.sleep(600);
    expect(readdirSync(home)).toEqual([]);
  },
  5000,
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
        expect(args.slice(0, 4)).toEqual(['-k', '-A', '--', '/bin/bash']);
        return executor.run('/bin/bash', args.slice(4), options);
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

test('an ordinary check keeps the original version 1 record for rollback', async () => {
  const { run, kept } = fixture();
  await run([{ name: 'ordinary', check: 'true', apply: 'exit 4' }]);
  const row = kept.get('scripts.step:ordinary');
  expect(row).toMatchObject({
    kind: 'record',
    formulaVersion: 1,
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
