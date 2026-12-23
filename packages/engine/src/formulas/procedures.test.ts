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
import type { Operation } from '../formula/formula.js';
import { runOperations } from '../formula/run.js';
import type { ProcedureDownInputs, ProcedureStepInputs } from '../layers/scripts.js';
import { builtInFormulas } from './index.js';
import { procedureDown, procedureDownThing, procedureStep, procedureThing } from './procedures.js';

type StepOf<T> = Partial<T> & { name: string };
const filled = <T extends { name: string }>(step: T) => ({
  apply: 'true',
  changeTimeoutSeconds: 5,
  checkTimeoutSeconds: 5,
  inputs: {},
  outputs: [],
  procedure: 'update',
  stage: 'server',
  ...step,
});

function fixture() {
  const home = makeScratchDirectory('procedure-home');
  const executor = localExecutor(programHost(home), new AbortController().signal);
  const kept: Kept[] = [];
  const changing: number[] = [];
  const carryOut = async (operations: readonly Operation[], through: Executor) =>
    runOperations(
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
      operations,
    );
  // Runs the steps of one stage as the Hub sends them: each waits for the one above it.
  const run = async (
    steps: readonly StepOf<ProcedureStepInputs>[],
    through: Executor = executor,
  ) => {
    const inputs = steps.map(filled);
    return carryOut(
      inputs.map((step, index) => {
        const above = inputs[index - 1];
        return operation(procedureStep, step, above ? [procedureThing(above)] : []);
      }),
      through,
    );
  };
  // Runs downs in the order given, each waiting for the one before it.
  const rollBack = async (
    downs: readonly (Omit<StepOf<ProcedureDownInputs>, 'reads'> & {
      down: string;
      reads?: readonly (StepOf<ProcedureStepInputs> & { check: string })[];
    })[],
    through: Executor = executor,
  ) => {
    const inputs = downs.map((step) => ({
      ...filled(step),
      reads: (step.reads ?? []).map(filled),
    }));
    return carryOut(
      inputs.map((step, index) => {
        const before = inputs[index - 1];
        return operation(procedureDown, step, before ? [procedureDownThing(before)] : []);
      }),
      through,
    );
  };
  const read = (file: string) => readFileSync(join(home, file), 'utf8');
  return { changing, executor, home, kept, read, rollBack, run };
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

test('an apply that cannot start fails before the change begins, for an action and a checked step', async () => {
  const { changing, home, run } = fixture();
  const check = 'test -f tool || exit 1';
  for (const step of [{}, { check }]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one run at a time.
    expect(await run([{ ...step, apply: 'touch tool; if', name: 'broken' }])).toMatchObject([
      { detail: expect.stringContaining('invalid Bash syntax in apply'), status: 'failed' },
    ]);
  }
  expect(changing).toEqual([]);
  const inputs = { IN: { output: 'place', step: 'above' } };
  expect(
    await run([
      { check: 'exit 0', name: 'above', outputs: ['place'] },
      { apply: 'touch tool', inputs, name: 'use' },
    ]),
  ).toMatchObject([
    { status: 'completed' },
    { detail: expect.stringContaining('missing output place'), status: 'failed' },
  ]);
  // A network change records its hold here, and the Agent takes the apply as started.
  expect(changing).toEqual([]);
  expect(existsSync(join(home, 'tool'))).toBe(false);
  // Nothing parses the apply of a step that holds.
  expect(await run([{ apply: 'if', check: 'exit 0', name: 'held' }])).toMatchObject([
    { detail: 'already holds', status: 'completed' },
  ]);
});

// The downs of docs/procedures.md, "Give a step a down".

test('a step carries its down and never runs it', async () => {
  const { home, run } = fixture();
  const down = 'touch undone';
  expect(
    await run([
      { check: 'test -f tool || exit 1', apply: 'touch tool', down, name: 'install' },
      { apply: 'exit 4', down, name: 'migrate' },
    ]),
  ).toMatchObject([{ status: 'completed' }, { status: 'failed' }]);
  expect(existsSync(join(home, 'undone'))).toBe(false);
});

test.each([0, 1, 2])(
  'a down runs after a check that exits %i, and the check then has to fail',
  async (before) => {
    const { kept, read, rollBack } = fixture();
    const step = {
      apply: 'echo apply >> log',
      check: `echo check >> log; test -f undone && exit $((1 + ${String(before)} % 2)); exit ${String(before)}`,
      down: 'echo down >> log; touch undone',
      name: 'install',
    };
    expect(await rollBack([step])).toMatchObject([
      {
        detail: 'down exited 0',
        id: 'procedures.down:update.server.install',
        status: 'completed',
      },
    ]);
    expect(read('log')).toBe('check\ndown\ncheck\n');
    expect(kept).toEqual([{ kind: 'none' }]);
  },
);

test('a step that still holds after its down was not rolled back', async () => {
  const { read, rollBack } = fixture();
  expect(
    await rollBack([{ check: 'exit 0', down: 'echo down >> log', name: 'install' }]),
  ).toMatchObject([
    { detail: 'the step still holds after its down; down exited 0', status: 'failed' },
  ]);
  expect(read('log')).toBe('down\n');
});

test('a check that cannot tell fails the down, before the down or after it', async () => {
  const { changing, home, rollBack } = fixture();
  expect(
    await rollBack([{ check: 'exit 3', down: 'touch undone', name: 'install' }]),
  ).toMatchObject([{ detail: expect.stringContaining('check exited 3'), status: 'failed' }]);
  expect(existsSync(join(home, 'undone'))).toBe(false);
  // A network change records its hold here, so a down that cannot run must not get here.
  expect(changing).toEqual([]);
  expect(
    await rollBack([
      { check: 'test ! -f undone || exit 3', down: 'touch undone', name: 'install' },
    ]),
  ).toMatchObject([
    { detail: expect.stringMatching(/check exited 3.*down exited 0/u), status: 'failed' },
  ]);
});

test('a down whose Bash does not parse fails before the change begins, for an action and a checked step', async () => {
  const { changing, home, rollBack } = fixture();
  const down = 'touch undone; if';
  for (const step of [{}, { check: 'exit 1' }]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one run at a time.
    expect(await rollBack([{ ...step, down, name: 'install' }])).toMatchObject([
      { detail: expect.stringContaining('invalid Bash syntax in down'), status: 'failed' },
    ]);
  }
  // A network change records its hold here, so a down that never ran must leave none.
  expect(changing).toEqual([]);
  expect(existsSync(join(home, 'undone'))).toBe(false);
});

test('a failed down says its exit, and the downs after it are skipped', async () => {
  const { home, rollBack } = fixture();
  expect(
    await rollBack([
      { check: 'exit 1', down: 'exit 4', name: 'last' },
      { down: 'touch first', name: 'first' },
    ]),
  ).toMatchObject([
    { detail: expect.stringMatching(/^down exited 4\. Check the script/u), status: 'failed' },
    { status: 'skipped' },
  ]);
  expect(existsSync(join(home, 'first'))).toBe(false);
});

test('the down of an action runs alone and succeeds on exit 0', async () => {
  const { read, rollBack } = fixture();
  const action = { apply: 'echo apply >> log', name: 'migrate' };
  expect(await rollBack([{ ...action, down: 'echo down >> log' }])).toMatchObject([
    { detail: 'down exited 0', status: 'completed' },
  ]);
  expect(await rollBack([{ ...action, down: 'exit 1' }])).toMatchObject([
    { detail: expect.stringContaining('down exited 1'), status: 'failed' },
  ]);
  expect(read('log')).toBe('down\n');
});

test.each([0, 1, 2])(
  'a down gets the outputs its check wrote on exit %i under their names, and one it did not write is not set',
  async (code) => {
    const { read, rollBack } = fixture();
    expect(
      await rollBack([
        {
          check: `test ! -f got || exit 1; printf 'v 1' > "$HANDSPIKE_OUTPUTS/version"; exit ${String(code)}`,
          down: `echo "$version \${other-unset} \${HANDSPIKE_OUTPUTS-unset} $IN $HANDSPIKE_STATE $PWD" > got`,
          inputs: { IN: 'input' },
          name: 'install',
          outputs: ['version', 'other'],
        },
      ]),
    ).toMatchObject([{ status: 'completed' }]);
    expect(read('got')).toMatch(/^v 1 unset unset input present \/.*procedure-home/u);
  },
);

const place = {
  apply: 'touch applied',
  // It does not hold, which does not keep it from writing its output.
  check:
    'echo place >> log; test -f place || exit 3; cat place > "$HANDSPIKE_OUTPUTS/path"; exit 2',
  name: 'place',
  outputs: ['path'],
};
const service = {
  apply: 'touch applied',
  check: 'echo service >> log; printf "$PLACE/service" > "$HANDSPIKE_OUTPUTS/unit"',
  inputs: { PLACE: { output: 'path', step: 'place' } },
  name: 'service',
  outputs: ['unit'],
};
const enable = {
  check: 'echo "check $UNIT" >> log; test ! -f undone || exit 1',
  down: 'echo "down $UNIT" >> log; touch undone',
  inputs: { UNIT: { output: 'unit', step: 'service' } },
  name: 'enable',
};

test('a down takes an output through a chain of checks, none of whose applies run', async () => {
  const { home, read, rollBack } = fixture();
  writeFileSync(join(home, 'place'), '/srv');
  expect(await rollBack([{ ...enable, reads: [place, service] }])).toMatchObject([
    { status: 'completed' },
  ]);
  expect(read('log')).toBe(
    'place\nservice\ncheck /srv/service\ndown /srv/service\ncheck /srv/service\n',
  );
  expect(existsSync(join(home, 'applied'))).toBe(false);
});

test('a down whose reads give no output fails without running, and names the step', async () => {
  const { changing, home, rollBack } = fixture();
  const action = { down: 'touch undone', name: 'mark' };
  const fails = async (down: Parameters<typeof rollBack>[0][number], detail: RegExp) => {
    expect(await rollBack([down])).toMatchObject([
      { detail: expect.stringMatching(detail), status: 'failed' },
    ]);
    expect(existsSync(join(home, 'undone'))).toBe(false);
  };
  await fails({ ...enable, reads: [place, service] }, /step place.*check exited 3/u);
  const silent = { ...service, check: 'true', inputs: {} };
  await fails({ ...enable, reads: [silent] }, /missing output unit from step service/u);
  await fails(
    { ...action, inputs: enable.inputs, reads: [silent] },
    /missing output unit from step service/u,
  );
  await fails({ ...enable, reads: [] }, /missing output unit from step service/u);
  expect(changing).toEqual([]);
});

test('each down reads its outputs again, and never takes one that an earlier down read', async () => {
  const { home, rollBack } = fixture();
  writeFileSync(join(home, 'place'), '/srv');
  expect(
    await rollBack([
      { down: 'rm place', inputs: service.inputs, name: 'last', reads: [place] },
      { down: 'touch undone', inputs: service.inputs, name: 'first' },
    ]),
  ).toMatchObject([
    { status: 'completed' },
    { detail: expect.stringContaining('missing output path from step place'), status: 'failed' },
  ]);
  expect(existsSync(join(home, 'undone'))).toBe(false);
});

test('a down stops at the time limit of its step’s change, not of its check', async () => {
  const { rollBack } = fixture();
  const down = 'sleep 1.5';
  expect(
    await rollBack([
      { checkTimeoutSeconds: 1, down, name: 'slow' },
      { changeTimeoutSeconds: 1, down, name: 'late' },
    ]),
  ).toMatchObject([{ status: 'completed' }, { status: 'failed' }]);
});

test('an elevated down fails as needing sudo before its checks and its body run', async () => {
  const { changing, executor, home, rollBack } = fixture();
  const through = discoveryExecutor({
    ...executor,
    run: async (program, args, options) =>
      program === '/usr/bin/sudo'
        ? { code: 1, stderr: 'a password is required', stdout: '' }
        : executor.run(program, args, options),
  });
  const read = { ...place, check: 'touch ran' };
  for (const step of [
    { elevation: 'root' as const, reads: [read] },
    { elevation: 'sudo' as const, reads: [read] },
    { reads: [{ ...read, elevation: 'root' as const }] },
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one run at a time.
    expect(
      await rollBack(
        [{ check: 'touch ran', down: 'touch ran', name: 'install', ...step }],
        through,
      ),
    ).toMatchObject([{ reason: 'needs-sudo', status: 'failed' }]);
  }
  expect(existsSync(join(home, 'ran'))).toBe(false);
  expect(changing).toEqual([]);
});

test('a down runs as its step’s apply does, and the check as the account the step gives it', async () => {
  const { executor, home, read, rollBack } = fixture();
  // Stands in for root: the launcher runs as the test's own account, marked as elevated.
  const authorized = {
    ...executor,
    run: async (program, args, options) =>
      program === '/usr/bin/sudo'
        ? executor.run('/bin/bash', args.slice(6), {
            ...options,
            env: { ...options?.env, AS_ROOT: 'root' },
          })
        : executor.run(program, args, options),
    sudoAuthorized: true,
  } satisfies Executor;
  const step = {
    check: `echo "check \${AS_ROOT-user}" >> log; test -f mark`,
    down: `echo "down \${AS_ROOT-user} $IN" >> log; rm mark`,
    elevation: 'root' as const,
    inputs: { IN: 'input' },
    name: 'mark',
  };
  writeFileSync(join(home, 'mark'), '');
  expect(await rollBack([step], authorized)).toMatchObject([{ status: 'completed' }]);
  writeFileSync(join(home, 'mark'), '');
  expect(await rollBack([{ ...step, checkAs: 'user' }], authorized)).toMatchObject([
    { status: 'completed' },
  ]);
  expect(read('log')).toBe(
    'check root\ndown root input\ncheck root\ncheck user\ndown root input\ncheck user\n',
  );
});

test('the description of a down names its step and the account of each part', () => {
  const step = { ...filled({ down: 'x', name: 'install' }), reads: [] };
  expect(procedureDown.describe(step)).toBe('run the down of install (user)');
  expect(procedureDown.describe({ ...step, check: 'x', elevation: 'root' })).toBe(
    'run the down of install (root, check as root)',
  );
  expect(procedureDown.changesNetwork?.({ ...step, changesNetwork: true })).toBe(true);
  expect(procedureDown.changesNetwork?.(step)).toBe(false);
});
