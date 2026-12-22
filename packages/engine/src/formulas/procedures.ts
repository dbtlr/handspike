import type { Formula, FormulaContext } from '../formula/formula.js';
import { procedureStepInputs } from '../layers/scripts.js';
import type { ProcedureStepInputs, Script } from '../layers/scripts.js';
import { environment, readOutputs } from './script-outputs.js';
import {
  bash,
  checkAccount,
  describePermissions,
  failureAdvice,
  probe,
  requirePermissions,
} from './scripts.js';

type StepName = Pick<ProcedureStepInputs, 'name' | 'procedure' | 'stage'>;

const subject = ({ name, procedure, stage }: StepName) => `${procedure}.${stage}.${name}`;

/**
 * The id of a procedure step's operation. A procedure's name and a stage's hold no dot, so the
 * parts can be read back.
 */
export const procedureThing = (step: StepName) => `procedures.step:${subject(step)}`;

type Checked = ProcedureStepInputs & { check: string };
const isChecked = (step: ProcedureStepInputs): step is Checked => step.check !== undefined;

// A checked step runs as a present step of `scripts.yaml` does.
const asScript = (step: Checked): Script => ({ ...step, state: 'present' });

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

const runApply = async (
  ctx: FormulaContext,
  step: ProcedureStepInputs,
  more: Record<string, string> = {},
) =>
  bash(
    ctx.executor,
    step.apply,
    { ...environment(ctx, step), ...more },
    step.changeTimeoutSeconds,
    'apply',
    step.elevation === 'root' ? 'root' : 'user',
  );

/**
 * One step of a procedure's stage. A step with a check runs as a present script step does. A step
 * without one is an action: nothing can tell that its work is done, so it runs its apply once, and
 * only the evidence of that apply completes it. Neither is a declaration of the Node's state, so
 * nothing is kept for drift.
 */
export const procedureStep: Formula<ProcedureStepInputs, number> = {
  name: 'procedures.step',
  version: 1,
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
    // Before a network change records its hold, so an action that cannot run leaves none.
    await requirePermissions(ctx.executor, step);
    return isChecked(step) ? probe(ctx, asScript(step)) : { known: true, found: 1 };
  },
  check: (_step, code) => code === 0,
  async apply(ctx, step) {
    await requirePermissions(ctx.executor, step);
    const code = await (isChecked(step) ? runApply(ctx, step) : runAction(ctx, step));
    return {
      ok: code === 0,
      detail: `apply exited ${code}${code ? `. ${failureAdvice}` : ''}`,
      ...(isChecked(step) ? {} : { written: new Map([[0, true]]) }),
    };
  },
  drift: 'none',
};
