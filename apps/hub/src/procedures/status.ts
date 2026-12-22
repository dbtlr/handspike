import type { Database } from 'bun:sqlite';

import type { NodeIdentity, RunIdentity } from '@handspike/api/identity.js';
import { escapeControlCharacters } from '@loomcli/core';

import { procedureStore } from '../database/procedures.js';
import type { ProcedureRunRecord, ProcedureRunState, StageState } from '../database/procedures.js';
import { runStore } from '../database/runs.js';
import type { RecordedOperation, RunRecord } from '../database/runs.js';

// What a procedure run did, read from the Hub's database: how far each stage got, and each step's
// status on each Node as the latest report left it, so a Node that reports after the procedure
// stopped still completes the picture.

/** How a stage's work on one Node ended, or where it stands. */
type NodeOutcome =
  /** The stage has not reached the Node. */
  | 'not-started'
  | 'running'
  | 'completed'
  | 'failed'
  /** The Hub cannot tell: the Node went away, or its Agent restarted while a step ran. */
  | 'unknown';

type StepStatus = {
  readonly name: string;
  readonly action: boolean;
  /** `interrupted` is a step the Agent stopped during; the detail says whether it had started. */
  readonly status: RecordedOperation['status'] | 'interrupted';
  readonly detail?: string;
};

export type ProcedureStatus = {
  readonly procedure: string;
  readonly state: ProcedureRunState;
  /** Why it stopped. */
  readonly reason?: string;
  readonly startedAt: string;
  readonly endedAt?: string;
  /** The stage the operator named to start from. */
  readonly from?: string;
  readonly inputs: Readonly<Record<string, string>>;
  readonly digest: string;
  readonly stages: readonly {
    readonly name: string;
    readonly state: StageState;
    readonly nodes: readonly {
      readonly node: NodeIdentity;
      readonly outcome: NodeOutcome;
      /** The run whose entries the Node's activity audit log holds. */
      readonly run?: RunIdentity;
      readonly steps: readonly StepStatus[];
    }[];
  }[];
};

/** The latest run of one procedure, as the list of procedures shows it. */
export type ProcedureSummary = Pick<
  ProcedureStatus,
  'procedure' | 'state' | 'startedAt' | 'endedAt'
>;

function outcomeOf(run: RunRecord | undefined, givenUp: boolean): NodeOutcome {
  if (run === undefined || run.outcome === 'refused' || run.outcome === 'withdrawn') {
    return 'not-started';
  }
  if (run.endedAt === undefined) {
    return givenUp ? 'unknown' : 'running';
  }
  if (run.operations.every(({ status }) => status === 'completed')) {
    return 'completed';
  }
  return run.operations.some(({ outcomeUnknown }) => outcomeUnknown) ? 'unknown' : 'failed';
}

/** How `record` stands now. */
export function procedureStatus(database: Database, record: ProcedureRunRecord): ProcedureStatus {
  const runs = runStore(database);
  const store = procedureStore(database);
  return {
    digest: record.digest,
    ...(record.endedAt !== undefined && { endedAt: record.endedAt }),
    ...(record.from !== undefined && { from: record.from }),
    inputs: record.inputs,
    procedure: record.procedure,
    ...(record.reason !== undefined && { reason: record.reason }),
    stages: record.stages.map(({ name, nodes, state }) => ({
      name,
      nodes: nodes.map(({ node, run: identity, steps }) => {
        const run = identity === undefined ? undefined : runs.get(identity);
        return {
          node,
          outcome: outcomeOf(run, identity !== undefined && store.givenUp(identity)),
          ...(identity !== undefined && { run: identity }),
          steps: steps.map(({ action, name: step }, index): StepStatus => {
            // A run holds one operation for each step, in the same order.
            const operation = run?.operations[index];
            const interrupted = operation?.outcomeUnknown === true || operation?.neverRan === true;
            return {
              action,
              ...(operation?.detail !== undefined && { detail: operation.detail }),
              name: step,
              status: interrupted ? 'interrupted' : (operation?.status ?? 'pending'),
            };
          }),
        };
      }),
      state,
    })),
    startedAt: record.startedAt,
    state: record.state,
  };
}

export const summaryOf = ({
  endedAt,
  procedure,
  startedAt,
  state,
}: ProcedureRunRecord): ProcedureSummary => ({
  ...(endedAt !== undefined && { endedAt }),
  procedure,
  startedAt,
  state,
});

export const describeSummary = ({
  endedAt,
  procedure,
  startedAt,
  state,
}: ProcedureSummary): string =>
  `${procedure}: ${state}, started ${startedAt}${endedAt === undefined ? '' : `, ended ${endedAt}`}.`;

const outcomeWords: Readonly<Record<NodeOutcome, string>> = {
  completed: 'completed',
  failed: 'did not complete',
  'not-started': 'not started',
  running: 'running',
  unknown: 'outcome unknown',
};
const stageWords: Readonly<Record<StageState, string>> = {
  completed: 'completed',
  pending: 'not started',
  running: 'running',
  stopped: 'stopped',
  waiting: 'waiting for its Nodes',
};

/** One stage with its Nodes and, unless `steps` is false, each step on each of them. */
export function describeStage(
  { name, nodes, state }: ProcedureStatus['stages'][number],
  { steps: showSteps = true }: { readonly steps?: boolean } = {},
): string[] {
  return [
    `Stage ${name}: ${stageWords[state]}`,
    ...nodes.flatMap(({ node, outcome, steps }) => [
      `  ${node}: ${outcomeWords[outcome]}`,
      ...(showSteps
        ? steps.map(
            ({ action, detail, name: step, status }) =>
              `    ${step}${action ? ' (action)' : ''}: ${status}${detail === undefined ? '' : `, ${detail}`}`,
          )
        : []),
    ]),
  ];
}

/** Input values as `name=value`, on one line whatever they hold. */
export const describeInputs = (inputs: Readonly<Record<string, string>>): string[] => {
  const each = Object.entries(inputs).map(
    ([name, value]) => `${name}=${escapeControlCharacters(value)}`,
  );
  return each.length === 0 ? [] : [`Inputs: ${each.join(', ')}`];
};

/** The whole run as lines for a person, why it stopped last. */
export function describeStatus(status: ProcedureStatus): string[] {
  return [
    describeSummary(status),
    ...describeInputs(status.inputs),
    ...(status.from === undefined ? [] : [`Started from stage ${status.from}.`]),
    ...status.stages.flatMap((stage) => describeStage(stage)),
    ...(status.reason === undefined ? [] : [`It stopped: ${status.reason}`]),
  ];
}
