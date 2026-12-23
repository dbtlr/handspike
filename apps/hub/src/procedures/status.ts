import type { Database } from 'bun:sqlite';

import type { NodeIdentity, RunIdentity } from '@handspike/api/identity.js';
import { thingsOfId } from '@handspike/engine/plan/declarations.js';
import { escapeControlCharacters } from '@loomcli/core';

import { behindStore } from '../database/behind.js';
import { isPaired } from '../database/pairing.js';
import { procedureStore } from '../database/procedures.js';
import type {
  ProcedureRunRecord,
  ProcedureRunState,
  RecordedStep,
  StageState,
} from '../database/procedures.js';
import { releaseStore } from '../database/releases.js';
import { runStore } from '../database/runs.js';
import type { RecordedOperation, RunRecord } from '../database/runs.js';
import { sameStage } from '../rollouts/gate.js';

// What a procedure run did, read from the Hub's database: how far each stage got, and each step's
// status on each Node as the latest report left it, so a Node that reports after the procedure
// stopped still completes the picture.

/** How a stage's work on one Node ended, or where it stands. */
export type NodeOutcome =
  /** The stage has not reached the Node. */
  | 'not-started'
  | 'running'
  | 'completed'
  | 'failed'
  /**
   * The Hub cannot tell: the Node went away or had yet to report as the procedure stopped, or its
   * Agent restarted while a step ran.
   */
  | 'unknown'
  /** The last stage finished without the Node, which has yet to match what the stage released. */
  | 'to-catch-up'
  /** The same for a Node whose pairing ended since: the Hub sends it nothing until an apply. */
  | 'missed'
  | 'caught-up'
  /** The same for a machine that was not paired. */
  | 'skipped';

/** The status of one listed declaration on a Node: `held` when the stage cannot bring it about. */
type ListedStatus = {
  readonly name: string;
  readonly status: StepStatus['status'] | 'held';
  readonly detail?: string;
};

type StepStatus = {
  readonly name: string;
  readonly action: boolean;
  /** `interrupted` is a step of unknown outcome, or one that never started; the detail says which. */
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
      /** The declarations a rollout stage lists for the Node, in place of steps. */
      readonly listed?: readonly ListedStatus[];
    }[];
  }[];
  /** The Nodes the last stage finished without that have yet to match what it released. */
  readonly catchUp: readonly NodeIdentity[];
};

/** The latest run of one procedure, or the rollback that followed it, as the list of procedures shows it. */
export type ProcedureSummary = Pick<ProcedureStatus, 'procedure' | 'startedAt' | 'endedAt'> & {
  readonly state: ProcedureRunState | 'rolling-back' | 'rolled-back' | 'rollback-stopped';
};

export function outcomeOf(run: RunRecord | undefined, givenUp: boolean): NodeOutcome {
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

// The status of an operation, with one an Agent's stop cut short told apart.
export const statusOf = ({ detail, neverRan, outcomeUnknown, status }: RecordedOperation) => ({
  ...(detail !== undefined && { detail }),
  status: outcomeUnknown || neverRan ? ('interrupted' as const) : status,
});

function stepStatus(
  { action, name }: RecordedStep,
  operation: RecordedOperation | undefined,
): StepStatus {
  return {
    action,
    name,
    ...(operation === undefined ? { status: 'pending' } : statusOf(operation)),
  };
}

type RecordedNode = ProcedureRunRecord['stages'][number]['nodes'][number];

// Furthest from done first, so that one declaration of two operations shows what it still lacks.
const byProgress: readonly ListedStatus['status'][] = [
  'held',
  'failed',
  'interrupted',
  'skipped',
  'working',
  'pending',
  'completed',
];

function listedStatuses(
  { listed = [], missed, part }: RecordedNode,
  run: RunRecord | undefined,
): ListedStatus[] {
  return listed.flatMap(({ name, text, thing }): ListedStatus[] => {
    // A problem without a name keeps the whole part from the Node.
    const problem =
      part?.problems.find((each) => each.name === name) ??
      part?.problems.find((each) => each.name === undefined);
    const found: Omit<ListedStatus, 'name'>[] = [
      ...(problem === undefined ? [] : [{ detail: problem.detail, status: 'held' as const }]),
      ...(run?.operations ?? []).filter(({ id }) => thingsOfId(id).includes(thing)).map(statusOf),
    ];
    const [first] = found.toSorted(
      (a, b) => byProgress.indexOf(a.status) - byProgress.indexOf(b.status),
    );
    if (first !== undefined) {
      return [{ ...first, name }];
    }
    if (text === null) {
      return [];
    }
    const settled = part !== undefined && missed === undefined;
    return [
      settled
        ? { detail: 'already holds', name, status: 'completed' }
        : { name, status: 'pending' },
    ];
  });
}

function partOutcome(
  { missed, part }: RecordedNode,
  run: RunRecord | undefined,
  givenUp: boolean,
  owed: 'to-catch-up' | 'missed' | 'caught-up',
): NodeOutcome {
  if (missed === 'unpaired') {
    return 'skipped';
  }
  if (missed !== undefined) {
    return owed;
  }
  if (part === undefined || (part.sends && (run === undefined || run.outcome === 'refused'))) {
    return 'not-started';
  }
  const outcome = part.sends ? outcomeOf(run, givenUp) : 'completed';
  return outcome === 'completed' && part.problems.length > 0 ? 'failed' : outcome;
}

/** How `record` stands now. */
export function procedureStatus(database: Database, record: ProcedureRunRecord): ProcedureStatus {
  const runs = runStore(database);
  const store = procedureStore(database);
  const releases = releaseStore(database);
  const behind = behindStore(database);
  // Only a Node that is behind catches up, and one is not once its pairing ended.
  const owed = (node: NodeIdentity, stage: string) => {
    const at = { procedure: record.procedure, stage };
    if (!releases.missed(node).some((each) => sameStage(each, at))) {
      return 'caught-up';
    }
    return behind.get(node) === undefined ? 'missed' : 'to-catch-up';
  };
  return {
    catchUp: record.stages.flatMap(({ name, nodes }) =>
      nodes.flatMap(({ missed, node }) => {
        const waits =
          missed === 'unpaired'
            ? !isPaired(database, node)
            : missed !== undefined && owed(node, name) === 'to-catch-up';
        return waits ? [node] : [];
      }),
    ),
    digest: record.digest,
    ...(record.endedAt !== undefined && { endedAt: record.endedAt }),
    ...(record.from !== undefined && { from: record.from }),
    inputs: record.inputs,
    procedure: record.procedure,
    ...(record.reason !== undefined && { reason: record.reason }),
    stages: record.stages.map(({ name, nodes, state }) => ({
      name,
      nodes: nodes.map((each) => {
        const { node, run: identity, steps } = each;
        const run = identity === undefined ? undefined : runs.get(identity);
        const givenUp = identity !== undefined && store.givenUp(identity);
        if (each.listed !== undefined) {
          return {
            listed: listedStatuses(each, run),
            node,
            outcome: partOutcome(each, run, givenUp, owed(node, name)),
            ...(identity !== undefined && { run: identity }),
            steps: [],
          };
        }
        return {
          node,
          outcome: outcomeOf(run, givenUp),
          ...(identity !== undefined && { run: identity }),
          // A run holds one operation for each step, in the same order.
          steps: steps.map((step, index) => stepStatus(step, run?.operations[index])),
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

const summaryWords: Readonly<Record<ProcedureSummary['state'], string>> = {
  completed: 'completed',
  'rollback-stopped': 'rollback stopped',
  'rolled-back': 'rolled back',
  'rolling-back': 'rolling back',
  running: 'running',
  stopped: 'stopped',
};

export const describeSummary = ({
  endedAt,
  procedure,
  startedAt,
  state,
}: ProcedureSummary): string =>
  `${procedure}: ${summaryWords[state]}, started ${startedAt}${endedAt === undefined ? '' : `, ended ${endedAt}`}.`;

const outcomeWords: Readonly<Record<NodeOutcome, string>> = {
  'caught-up': 'caught up',
  completed: 'completed',
  failed: 'did not complete',
  missed: 'missed the stage, and is sent nothing until you apply',
  'not-started': 'not started',
  running: 'running',
  skipped: 'skipped, it was not paired',
  'to-catch-up': 'still has to catch up',
  unknown: 'outcome unknown',
};
export const stageWords: Readonly<Record<StageState, string>> = {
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
    ...nodes.flatMap(({ listed = [], node, outcome, steps }) => [
      `  ${node}: ${outcomeWords[outcome]}`,
      ...(showSteps
        ? steps.map(
            ({ action, detail, name: step, status }) =>
              `    ${step}${action ? ' (action)' : ''}: ${status}${detail === undefined ? '' : `, ${detail}`}`,
          )
        : []),
      ...(showSteps
        ? listed.map(
            ({ detail, name: what, status }) =>
              `    ${what}: ${status}${detail === undefined ? '' : `, ${detail}`}`,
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

/** Names the Nodes that still have to catch up, when there are any. */
export const describeCatchUp = ({ catchUp }: Pick<ProcedureStatus, 'catchUp'>): string[] =>
  catchUp.length === 0 ? [] : [`Still to catch up: ${catchUp.join(', ')}.`];

/** The whole run as lines for a person, why it stopped last. */
export function describeStatus(status: ProcedureStatus): string[] {
  return [
    describeSummary(status),
    ...describeInputs(status.inputs),
    ...(status.from === undefined ? [] : [`Started from stage ${status.from}.`]),
    ...status.stages.flatMap((stage) => describeStage(stage)),
    ...describeCatchUp(status),
    ...(status.reason === undefined ? [] : [`It stopped: ${status.reason}`]),
  ];
}
