import type { Database } from 'bun:sqlite';

import type { NodeIdentity } from '@handspike/api/identity.js';
import { maxRunBytes, maxRunOperations, runOperationSchema } from '@handspike/api/run.js';
import type { NetworkChecks, RunOperation } from '@handspike/api/run.js';
import { operation } from '@handspike/engine/formula/formula.js';
import type { Operation } from '@handspike/engine/formula/formula.js';
import { describeOperation } from '@handspike/engine/formula/run.js';
import { builtInFormulas } from '@handspike/engine/formulas/index.js';
import {
  procedureDown,
  procedureDownThing,
  procedureStep,
  procedureThing,
} from '@handspike/engine/formulas/procedures.js';
import type { ProcedureDownInputs, ProcedureStepInputs } from '@handspike/engine/layers/scripts.js';
import { EX_DATAERR, FatalError } from '@loomcli/core';

import { networkChecksProblem } from '../apply/plan.js';
import { networkChecksFor } from '../database/network-hold.js';
import type { RunChange } from '../database/runs.js';

// The operations that carry a stage's steps, or their downs, to a Node.

/** The procedure cannot run as the operator asked for it. */
export class ProcedureRefusedError extends FatalError {
  static override readonly code = 'procedure-refused';
  static override readonly exitCode = EX_DATAERR;

  constructor(message: string) {
    super(message);
    this.name = 'ProcedureRefusedError';
  }
}

/**
 * Why a stage that changes the network cannot be sent to `node`, or `undefined` when it can: the
 * check that follows needs something the Hub does not have.
 */
export function networkProblem(
  database: Database,
  node: NodeIdentity,
  steps: readonly ProcedureStepInputs[],
): string | undefined {
  const step = steps.find((each) => each.changesNetwork === true);
  if (step === undefined) {
    return undefined;
  }
  const lacks = networkChecksProblem(database, node, networkChecksFor(database, node));
  return (
    lacks &&
    `step ${step.name} of stage ${step.stage} changes the network of ${node}, whose connection check needs ${lacks}`
  );
}

// A step or down that changes the network is an attended barrier followed by the Node's connection
// checks.
function sendable(
  checks: NetworkChecks,
  { changesNetwork, name, stage }: ProcedureStepInputs,
  planned: Operation,
): RunOperation {
  const network = changesNetwork === true;
  const parsed = runOperationSchema.safeParse({
    ...planned,
    attended: network,
    barrier: network,
    ...(network && { network: checks }),
  });
  if (!parsed.success) {
    throw new ProcedureRefusedError(
      `step ${name} of stage ${stage} cannot be sent: ${parsed.error.issues.map(({ message }) => message).join('; ')}`,
    );
  }
  return parsed.data;
}

/**
 * The run a stage is on a Node: one operation for each step, each waiting for the one above it.
 * `checks` follow each step that changes the network, as `networkChecksFor` gives them.
 */
export function stageOperations(
  checks: NetworkChecks,
  steps: readonly ProcedureStepInputs[],
): RunOperation[] {
  return steps.map((step, index) => {
    const above = steps[index - 1];
    const requires = above === undefined ? [] : [procedureThing(above)];
    return sendable(checks, step, operation(procedureStep, step, requires));
  });
}

/**
 * The run that rolls a stage back on a Node: one operation for each of `downs`, in the order given,
 * each waiting for the one before it.
 */
export function downOperations(
  checks: NetworkChecks,
  downs: readonly ProcedureDownInputs[],
): RunOperation[] {
  return downs.map((down, index) => {
    const before = downs[index - 1];
    const requires = before === undefined ? [] : [procedureDownThing(before)];
    return sendable(checks, down, operation(procedureDown, down, requires));
  });
}

// Room for what a push carries beside its operations.
const pushMargin = 4096;

/** Says that `what` is more than one run carries to `node`, or `undefined` when it is not. */
export function sizeProblem(
  what: string,
  node: string,
  operations: readonly RunOperation[],
): string | undefined {
  if (operations.length > maxRunOperations) {
    return `${what} is ${String(operations.length)} operations for ${node}, and one run carries at most ${String(maxRunOperations)}`;
  }
  const bytes = Buffer.byteLength(JSON.stringify(operations));
  const most = maxRunBytes - pushMargin;
  return bytes > most
    ? `${what} is ${String(bytes)} bytes for ${node}, and one run carries at most ${String(most)}`
    : undefined;
}

/** The same for the downs of a stage. */
export const rollbackSizeProblem = (
  stage: string,
  node: NodeIdentity,
  operations: readonly RunOperation[],
): string | undefined => sizeProblem(`the rollback of stage ${stage}`, node, operations);

/** What the activity audit log says of each step a stage's run carries out: never an input value. */
export const plannedChanges = (steps: readonly ProcedureStepInputs[]): RunChange[] =>
  steps.map((step) => ({
    action: 'run',
    detail: `stage ${step.stage} of procedure ${step.procedure}: ${describeOperation(builtInFormulas, operation(procedureStep, step))}`,
    item: step.name,
    operation: procedureThing(step),
    provider: 'procedures',
  }));

/** The same for each down of a stage's rollback, which names it as one. */
export const plannedDowns = (downs: readonly ProcedureDownInputs[]): RunChange[] =>
  downs.map((down) => ({
    action: 'run',
    detail: `rollback of stage ${down.stage} of procedure ${down.procedure}: ${describeOperation(builtInFormulas, operation(procedureDown, down))}`,
    item: down.name,
    operation: procedureDownThing(down),
    provider: 'procedures',
  }));
