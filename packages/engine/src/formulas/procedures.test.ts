import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { programHost } from '../executor/contract-suite.js';
import type { Executor } from '../executor/executor.js';
import { localExecutor } from '../executor/local.js';
import { discoveryExecutor } from '../executor/sudo.js';
import type { Kept } from '../formula/drift.js';
import { operation } from '../formula/formula.js';
import { runOperations } from '../formula/run.js';
import type { ProcedureStepInputs } from '../layers/scripts.js';
import { builtInFormulas } from './index.js';
import { procedureStep, procedureThing } from './procedures.js';

function fixture() {
  const home = makeScratchDirectory('procedure-home');
  const executor = localExecutor(programHost(home), new AbortController().signal);
  const kept: Kept[] = [];
  const changing: number[] = [];
  // Runs the steps of one stage as the Hub sends them: each waits for the one above it.
  const run = async (
    steps: readonly (Partial<ProcedureStepInputs> & { name: string })[],
    through: Executor = executor,
  ) => {
    const inputs = steps.map((step) => ({
      apply: 'true',
      changeTimeoutSeconds: 5,
      checkTimeoutSeconds: 5,
      inputs: {},
      outputs: [],
      procedure: 'update',
      stage: 'server',
      ...step,
    }));
    return runOperations(
      {
        backupDir: join(home, 'backup'),
        beforeChange: async (index) => {
          changing.push(index);
        },
        ended: (_result, _index, entry) => {
          kept.push(entry);
        },
        executor: through,
        formulas: builtInFormulas,
        secrets: [],
        starting: async () => {},
      },
      inputs.map((step, index) => {
        const above = inputs[index - 1];
        return operation(procedureStep, step, above ? [procedureThing(above)] : []);
      }),
    );
  };
  const read = (file: string) => readFileSync(join(home, file), 'utf8');
  return { changing, executor, home, kept, read, run };
}

test('an action runs its apply once for each run, and is never kept for drift', async () => {
  const { kept, read, run } = fixture();
  const action = { apply: 'echo ran >> log', name: 'backup' };
  expect(await run([action])).toMatchObject([
    { detail: 'apply exited 0', id: 'procedures.step:update.server.backup', status: 'completed' },
  ]);
  expect(read('log')).toBe('ran\n');
  expect(await run([action])).toMatchObject([{ status: 'completed' }]);
  expect(read('log')).toBe('ran\nran\n');
  expect(kept).toEqual([{ kind: 'none' }, { kind: 'none' }]);
});

test('a step whose check holds is settled, and one whose check fails runs and is checked again', async () => {
  const { home, kept, read, run } = fixture();
  const step = { apply: 'echo x >> tool', check: 'test -f tool || exit 1', name: 'install' };
  expect(await run([step])).toMatchObject([{ status: 'completed' }]);
  expect(await run([step])).toMatchObject([{ detail: 'already holds', status: 'completed' }]);
  expect(read('tool')).toBe('x\n');
  expect(await run([{ ...step, apply: 'true', check: 'exit 2' }])).toMatchObject([
    { detail: expect.stringContaining('the check still fails after apply'), status: 'failed' },
  ]);
  expect(await run([{ ...step, apply: 'touch never', check: 'exit 3' }])).toMatchObject([
    { detail: expect.stringContaining('check exited 3'), status: 'failed' },
  ]);
  expect(existsSync(join(home, 'never'))).toBe(false);
  expect(new Set(kept.map(({ kind }) => kind))).toEqual(new Set(['none']));
});

test('an action writes its outputs from its apply, and a checked step from its check', async () => {
  const { read, run } = fixture();
  const results = await run([
    { apply: 'printf /made > "$HANDSPIKE_OUTPUTS/place"', name: 'backup', outputs: ['place'] },
    {
      apply: 'test -z "$HANDSPIKE_OUTPUTS" || exit 9; touch checked',
      check: 'test -f checked || exit 1; printf "$IN+" > "$HANDSPIKE_OUTPUTS/more"',
      inputs: { IN: { output: 'place', step: 'backup' } },
      name: 'checked',
      outputs: ['more'],
    },
    {
      apply: 'printf %s "$IN" > got',
      inputs: { IN: { output: 'more', step: 'checked' } },
      name: 'use',
    },
  ]);
  expect(results.map(({ status }) => status)).toEqual(['completed', 'completed', 'completed']);
  expect(read('got')).toBe('/made+');
});

test('an output an action did not write fails the step that takes it, not the action', async () => {
  const { run } = fixture();
  expect(
    await run([
      { name: 'backup', outputs: ['place'] },
      { inputs: { IN: { output: 'place', step: 'backup' } }, name: 'use' },
    ]),
  ).toMatchObject([
    { status: 'completed' },
    { detail: expect.stringContaining('missing output place'), status: 'failed' },
  ]);
});

test('a failed action fails with its exit, is not tried again, and skips the steps below it', async () => {
  const { home, read, run } = fixture();
  expect(
    await run([
      { apply: 'echo ran >> log; exit 4', name: 'backup' },
      { apply: 'touch below', name: 'below' },
      { apply: 'touch below', name: 'last' },
    ]),
  ).toMatchObject([
    { detail: expect.stringContaining('apply exited 4'), status: 'failed' },
    { status: 'skipped' },
    { status: 'skipped' },
  ]);
  expect(read('log')).toBe('ran\n');
  expect(existsSync(join(home, 'below'))).toBe(false);
});

test('an output that cannot be read says that the apply already ran', async () => {
  const { run } = fixture();
  expect(
    await run([{ apply: 'mkdir "$HANDSPIKE_OUTPUTS/place"', name: 'backup', outputs: ['place'] }]),
  ).toMatchObject([
    {
      detail: expect.stringMatching(/apply exited 0, but .*place must be a file/u),
      status: 'failed',
    },
  ]);
});

test('an elevated action fails as needing sudo before its body runs', async () => {
  const { changing, executor, home, run } = fixture();
  const asked: string[] = [];
  const through = discoveryExecutor({
    ...executor,
    run: async (program, args, options) => {
      if (program === '/usr/bin/sudo') {
        asked.push(args.join(' '));
        return { code: 1, stderr: 'a password is required', stdout: '' };
      }
      return executor.run(program, args, options);
    },
  });
  for (const elevation of ['root', 'sudo'] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one run at a time.
    expect(await run([{ apply: 'touch ran', elevation, name: 'install' }], through)).toMatchObject([
      { reason: 'needs-sudo', status: 'failed' },
    ]);
  }
  expect(existsSync(join(home, 'ran'))).toBe(false);
  // A network change records its hold here, so an action that cannot run must not get here.
  expect(changing).toEqual([]);
  expect(asked.every((args) => args.includes('-ll'))).toBe(true);
});

test('the description tells an action from a checked step, and the account of each', () => {
  const base = {
    apply: 'x',
    changeTimeoutSeconds: 5,
    checkTimeoutSeconds: 5,
    inputs: {},
    name: 'install',
    outputs: [],
    procedure: 'update',
    stage: 'server',
  };
  expect(procedureStep.describe(base)).toBe('run install once (user)');
  expect(procedureStep.describe({ ...base, check: 'x', checkAs: 'user', elevation: 'root' })).toBe(
    'check install and run apply if needed (root, check as user)',
  );
  expect(procedureStep.changesNetwork?.({ ...base, changesNetwork: true })).toBe(true);
  expect(procedureStep.changesNetwork?.(base)).toBe(false);
});

test('Bash that does not parse fails before anything runs', async () => {
  const { home, run } = fixture();
  writeFileSync(join(home, 'seed'), '');
  expect(await run([{ apply: 'rm seed; if', name: 'broken' }])).toMatchObject([
    { detail: expect.stringContaining('invalid Bash syntax in apply'), status: 'failed' },
  ]);
  expect(existsSync(join(home, 'seed'))).toBe(true);
});
