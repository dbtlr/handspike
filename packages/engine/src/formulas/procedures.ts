import { OutcomeUnknownError } from '../executor/bounded.js';
import { NeedsSudoError } from '../executor/sudo.js';
import type { Formula, FormulaContext } from '../formula/formula.js';
import { procedureDownInputs, procedureStepInputs } from '../layers/scripts.js';
import type { ProcedureDownInputs, ProcedureStepInputs, Script } from '../layers/scripts.js';
import { environment, readOutputs } from './script-outputs.js';
import {
  checkAccount,
  describePermissions,
  failureAdvice,
  parseBash,
  probe,
  requirePermissions,
  runCheck,
} from './scripts.js';

type StepName = Pick<ProcedureStepInputs, 'name' | 'procedure' | 'stage'>;

const subject = ({ name, procedure, stage }: StepName) => `${procedure}.${stage}.${name}`;

/**
 * The id of a procedure step's operation. A procedure's name and a stage's hold no dot, so the
 * parts can be read back.
 */
export const procedureThing = (step: StepName) => `procedures.step:${subject(step)}`;

/** The id of the operation that runs a procedure step's down. */
export const procedureDownThing = (step: StepName) => `procedures.down:${subject(step)}`;

type Checked = ProcedureStepInputs & { check: string };
const isChecked = <Step extends ProcedureStepInputs>(step: Step): step is Step & Checked =>
  step.check !== undefined;

// A checked step runs as a present step of `scripts.yaml` does.
const asScript = (step: Checked): Script => ({ ...step, state: 'present' });

const account = ({ elevation }: ProcedureStepInputs) => (elevation === 'root' ? 'root' : 'user');

// An action writes its outputs from its apply, since it has no check to write them from.
async function runAction(ctx: FormulaContext, step: ProcedureStepInputs) {
  const directory = await ctx.executor.temporaryDirectory();
  try {
    const code = await runApply(ctx, step, { HANDSPIKE_OUTPUTS: directory });
    if (code === 0) {
      try {
        ctx.outputs.set(step.name, await readOutputs(ctx.executor, directory, step.outputs));
      } catch (error) {
        throw new Error(
          `apply exited 0, but its outputs could not be read: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    }
    return code;
  } finally {
    await ctx.executor.remove(directory);
  }
}

// Fills in the apply's environment and parses its Bash, and gives what runs it.
const parseApply = async (
  ctx: FormulaContext,
  step: ProcedureStepInputs,
  more: Record<string, string> = {},
) =>
  parseBash(
    ctx.executor,
    step.apply,
    { ...environment(ctx, step), ...more },
    step.changeTimeoutSeconds,
    'apply',
    account(step),
  );

async function runApply(...apply: Parameters<typeof parseApply>): Promise<number> {
  const run = await parseApply(...apply);
  return run();
}

/**
 * One step of a procedure's stage. A step with a check runs as a present script step does. A step
 * without one is an action: nothing can tell that its work is done, so it runs its apply once, and
 * only the evidence of that apply completes it. Neither is a declaration of the Node's state, so
 * nothing is kept for drift. Version 2 carries the step's down, which only `procedures.down` runs, so
 * that the approval of a procedure binds it.
 */
export const procedureStep: Formula<ProcedureStepInputs, number> = {
  name: 'procedures.step',
  version: 2,
  privilege: 'user',
  inputs: procedureStepInputs,
  changesNetwork: (step) => step.changesNetwork === true,
  subject,
  describe: (step) =>
    isChecked(step)
      ? `check ${step.name} and run apply if needed (${step.elevation ?? 'user'}, check as ${checkAccount(asScript(step))}${describePermissions(step)})`
      : `run ${step.name} once (${step.elevation ?? 'user'}${describePermissions(step)})`,
  async probe(ctx, step) {
    if (!isChecked(step) && ctx.written === true) {
      return { known: true, found: 0 };
    }
    await requirePermissions(ctx.executor, step);
    const probed = isChecked(step)
      ? await probe(ctx, asScript(step))
      : { known: true as const, found: 1 };
    // Whatever keeps the apply from running fails here, before a network change records its hold and
    // before the apply counts as started.
    if (ctx.written !== true && probed.known && probed.found !== 0) {
      await parseApply(ctx, step);
    }
    return probed;
  },
  check: (_step, code) => code === 0,
  async apply(ctx, step) {
    await requirePermissions(ctx.executor, step);
    const code = await (isChecked(step) ? runApply(ctx, step) : runAction(ctx, step));
    return {
      ok: code === 0,
      detail: `apply exited ${code}${code ? `. ${failureAdvice}` : ''}`,
      written: new Map([[0, true]]),
    };
  },
  drift: 'none',
};

// Runs the check of a step above for the outputs it writes, whether or not the step holds.
async function readStep(ctx: FormulaContext, step: Checked) {
  await requirePermissions(ctx.executor, step);
  try {
    await runCheck(ctx, asScript(step), () => true);
  } catch (error) {
    if (error instanceof NeedsSudoError || error instanceof OutcomeUnknownError) {
      throw error;
    }
    throw new Error(
      `cannot read the outputs of step ${step.name}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

// Collects what the down takes, and throws for whatever keeps the down from running.
async function prepareDown(ctx: FormulaContext, step: ProcedureDownInputs) {
  // A down takes only what its own reads supply, never what an earlier down of the run read.
  ctx.outputs.clear();
  await requirePermissions(ctx.executor, step);
  for (const read of step.reads) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- a read can take outputs of the ones before it.
    await readStep(ctx, read);
  }
  if (isChecked(step)) {
    await runCheck(ctx, asScript(step), () => true);
  }
  await parseDown(ctx, step);
}

// Fills in the down's environment and parses its Bash, and gives what runs it. It throws for an
// input whose output no read supplied.
const parseDown = async (ctx: FormulaContext, step: ProcedureDownInputs) =>
  parseBash(
    ctx.executor,
    step.down,
    { ...Object.fromEntries(ctx.outputs.get(step.name) ?? []), ...environment(ctx, step) },
    step.changeTimeoutSeconds,
    'down',
    account(step),
  );

/**
 * The down of one step of a procedure's stage, which takes back what the step's apply did. The down
 * gets the step's inputs, with each output of a step above read again through the checks in `reads`,
 * and the outputs that the step's own check wrote just before it. The step's check must then find
 * that the step no longer holds. An action has no check, so its down completes on its own exit.
 */
export const procedureDown: Formula<ProcedureDownInputs, boolean> = {
  name: 'procedures.down',
  version: 1,
  privilege: 'user',
  inputs: procedureDownInputs,
  changesNetwork: (step) => step.changesNetwork === true,
  subject,
  describe: (step) =>
    `run the down of ${step.name} (${step.elevation ?? 'user'}${isChecked(step) ? `, check as ${checkAccount(asScript(step))}` : ''}${describePermissions(step)})`,
  // Finds whether this operation has taken the step back. Everything that can keep the down from
  // running fails here, before a network change records its hold.
  async probe(ctx, step) {
    if (ctx.written !== true) {
      await prepareDown(ctx, step);
      return { known: true, found: false };
    }
    if (isChecked(step)) {
      await requirePermissions(ctx.executor, step);
      if ((await runCheck(ctx, asScript(step), () => false)) === 0) {
        throw new Error('the step still holds after its down');
      }
    }
    return { known: true, found: true };
  },
  check: (_step, takenBack) => takenBack,
  async apply(ctx, step) {
    await requirePermissions(ctx.executor, step);
    const run = await parseDown(ctx, step);
    const code = await run();
    return {
      ok: code === 0,
      detail: `down exited ${code}${code ? `. ${failureAdvice}` : ''}`,
      written: new Map([[0, true]]),
    };
  },
  drift: 'none',
};
