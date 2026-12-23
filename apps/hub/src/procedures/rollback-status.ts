import type { Database } from 'bun:sqlite';

import type { NodeIdentity, RunIdentity } from '@handspike/api/identity.js';

import { isRolledBack } from '../database/attempts.js';
import { procedureStore } from '../database/procedures.js';
import type {
  ProcedureRunState,
  RecordedDown,
  RecordedLeft,
  RollbackRecord,
  StageState,
} from '../database/procedures.js';
import { runStore } from '../database/runs.js';
import type { RecordedOperation, RunRecord } from '../database/runs.js';
import { hasDowns } from './rollback.js';
import { outcomeOf, stageWords, statusOf } from './status.js';
import type { NodeOutcome, ProcedureSummary } from './status.js';

// What a rollback did, read from the Hub's database as the status of a run is: each down as the
// latest report left it, and what the rollback leaves in place.

type DownStatus = {
  /** The step's name. */
  readonly name: string;
  /** Absent for a step that the folder no longer declares. */
  readonly action?: boolean;
  readonly status:
    | 'rolled-back'
    | 'down-failed'
    | 'interrupted'
    | 'skipped'
    | 'working'
    | 'pending'
    | 'left-in-place';
  readonly detail?: string;
};

/** `delivered` is a rollout stage that released, which no rollback takes back. */
type Untouched = 'left-in-place' | 'delivered';

export type RollbackStatus = {
  /** `completed` once the attempt was rolled back, also by reports that came after a stop. */
  readonly state: ProcedureRunState;
  /** Why it stopped. */
  readonly reason?: string;
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly digest: string;
  /** In the order they roll back. */
  readonly stages: readonly {
    readonly name: string;
    readonly state: StageState | Untouched;
    readonly nodes: readonly {
      readonly node: NodeIdentity;
      readonly outcome: NodeOutcome | Untouched;
      /** The run whose entries the Node's activity audit log holds. */
      readonly run?: RunIdentity;
      readonly downs: readonly DownStatus[];
    }[];
  }[];
};

const downWords: Readonly<Record<ReturnType<typeof statusOf>['status'], DownStatus['status']>> = {
  completed: 'rolled-back',
  failed: 'down-failed',
  interrupted: 'interrupted',
  pending: 'pending',
  skipped: 'skipped',
  working: 'working',
};

function downStatus(
  { action, name }: RecordedDown,
  operation: RecordedOperation | undefined,
): DownStatus {
  if (operation === undefined) {
    return { action, name, status: 'pending' };
  }
  const { detail, status } = statusOf(operation);
  return { action, name, status: downWords[status], ...(detail !== undefined && { detail }) };
}

function leftStatus(left: RecordedLeft, node: NodeIdentity): DownStatus[] {
  if (left.why === 'released') {
    return [];
  }
  const reasons: Readonly<Record<typeof left.why, string>> = {
    'new-machine': `${node} is a new machine since`,
    'no-down': 'it declares no down',
    'node-undeclared': `the Fleet configuration no longer declares ${node}`,
    'step-undeclared': 'the procedure no longer declares it',
  };
  const { action, name, why } = left;
  return [
    {
      ...(action !== undefined && { action }),
      detail: reasons[why],
      name,
      status: 'left-in-place',
    },
  ];
}

type RecordedStage = RollbackRecord['stages'][number];
type StageStatus = RollbackStatus['stages'][number];

function stageState(
  stage: RecordedStage,
  untouched: Untouched,
  nodes: StageStatus['nodes'],
): StageStatus['state'] {
  if (!hasDowns(stage)) {
    return untouched;
  }
  const done = nodes.every(({ outcome }) => outcome === 'completed' || outcome === untouched);
  return stage.state === 'stopped' && done ? 'completed' : stage.state;
}

function nodeStatus(
  { downs, left, node, run: identity }: RecordedStage['nodes'][number],
  untouched: Untouched,
  run: RunRecord | undefined,
  givenUp: boolean,
): StageStatus['nodes'][number] {
  return {
    // A run holds one operation for each down, in the same order.
    downs: [
      ...downs.map((down, index) => downStatus(down, run?.operations[index])),
      ...left.flatMap((each) => leftStatus(each, node)),
    ],
    node,
    outcome: downs.length === 0 ? untouched : outcomeOf(run, givenUp),
    ...(identity !== undefined && { run: identity }),
  };
}

/** How the rollback of `record` stands now. */
export function rollbackStatus(database: Database, record: RollbackRecord): RollbackStatus {
  const runs = runStore(database);
  const store = procedureStore(database);
  // Late reports can finish what stopped.
  const state = isRolledBack(database, record.identity) ? 'completed' : record.state;
  const stages = record.stages.map((stage): StageStatus => {
    const untouched = stage.rollout === true ? 'delivered' : 'left-in-place';
    const nodes = stage.nodes.map((each) =>
      nodeStatus(
        each,
        untouched,
        each.run === undefined ? undefined : runs.get(each.run),
        each.run !== undefined && store.givenUp(each.run),
      ),
    );
    return {
      name: stage.name,
      nodes,
      state: stageState(stage, untouched, nodes),
    };
  });
  return {
    digest: record.digest,
    ...(record.endedAt !== undefined && { endedAt: record.endedAt }),
    ...(record.reason !== undefined && state !== 'completed' && { reason: record.reason }),
    stages,
    startedAt: record.startedAt,
    state,
  };
}

/** The line of `rollback` in the list of procedures, when it is the latest thing `procedure` did. */
export const rollbackSummary = (
  procedure: string,
  { endedAt, startedAt, state }: RollbackStatus,
): ProcedureSummary => ({
  ...(endedAt !== undefined && { endedAt }),
  procedure,
  startedAt,
  state: (
    { completed: 'rolled-back', running: 'rolling-back', stopped: 'rollback-stopped' } as const
  )[state],
});

const nodeWords: Readonly<Record<StageStatus['nodes'][number]['outcome'], string>> = {
  'caught-up': 'caught up',
  completed: 'rolled back',
  delivered: 'delivered, not rolled back',
  failed: 'did not complete',
  'left-in-place': 'left in place',
  missed: 'missed the stage',
  'not-started': 'not started',
  running: 'rolling back',
  skipped: 'skipped',
  'to-catch-up': 'still has to catch up',
  unknown: 'outcome unknown',
};
const rollbackStageWords: Readonly<Record<StageStatus['state'], string>> = {
  ...stageWords,
  completed: 'rolled back',
  delivered:
    'delivered, not rolled back. To take it back, restore the earlier text in the folder and run the procedure again.',
  'left-in-place': 'left in place',
  running: 'rolling back',
};

/** One stage of a rollback with its Nodes, each down and each step left in place. */
export const describeRollbackStage = ({ name, nodes, state }: StageStatus): string[] => [
  `Stage ${name}: ${rollbackStageWords[state]}`,
  ...nodes.flatMap(({ downs, node, outcome }) => [
    `  ${node}: ${nodeWords[outcome]}`,
    ...downs.map(
      ({ action, detail, name: step, status }) =>
        `    ${step}${action === true ? ' (action)' : ''}: ${status.replaceAll('-', ' ')}${detail === undefined ? '' : `, ${detail}`}`,
    ),
  ]),
];

/** The whole rollback as lines for a person, why it stopped last. */
export function describeRollback({
  endedAt,
  reason,
  stages,
  startedAt,
  state,
}: RollbackStatus): string[] {
  const words = { completed: 'Rolled back', running: 'Rolling back', stopped: 'Rollback stopped' };
  return [
    `${words[state]}, started ${startedAt}${endedAt === undefined ? '' : `, ended ${endedAt}`}.`,
    ...stages.flatMap(describeRollbackStage),
    ...(reason === undefined ? [] : [`The rollback stopped: ${reason}`]),
  ];
}
