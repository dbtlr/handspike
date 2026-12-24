import type { Database } from 'bun:sqlite';

import type { NodeIdentity, RunIdentity } from '@handspike/api/identity.js';
import { canonicalJson } from '@handspike/api/json.js';
import type { RunOperation } from '@handspike/api/run.js';
import type { ProcedureStepInputs } from '@handspike/engine/layers/scripts.js';
import type { ExclusiveLock } from '@handspike/service/exclusive-lock.js';

import { settleRuns } from '../apply/apply.js';
import { defaultStopBoundMs, within } from '../apply/finisher.js';
import { takePushLock } from '../apply/push-lock.js';
import { agentConnections } from '../database/agent-connections.js';
import { attemptWork, latestRecorded } from '../database/attempts.js';
import type { RecordedMachine } from '../database/attempts.js';
import { networkChecksFor, networkDetail, networkHold } from '../database/network-hold.js';
import { pairingOf } from '../database/pairing.js';
import { newProcedureRunIdentity, procedureStore } from '../database/procedures.js';
import type {
  ProcedureRunIdentity,
  ProcedureRunRecord,
  RecordedStep,
  RollbackRecord,
} from '../database/procedures.js';
import { runStore } from '../database/runs.js';
import type { RunChange, RunRecord } from '../database/runs.js';
import { lastReports } from '../database/stores.js';
import { finishWithout } from '../rollouts/missed.js';
import type { RunPusher } from '../runs/push.js';
import { recordRaising } from '../store/state.js';
import {
  describeChange,
  describeDownChange,
  describeDownFailure,
  describeNodeFailure,
  describePartFailure,
  withoutSource,
} from './describe.js';
import { downsOf } from './downs.js';
import { listedNetworkProblem } from './listed.js';
import { describeUndecided, undecidedNodes } from './machines.js';
import {
  downOperations,
  networkProblem,
  plannedChanges,
  plannedDowns,
  rollbackSizeProblem,
  stageOperations,
} from './operations.js';
import { recordRelease, sendPart } from './part.js';
import type { RolloutReading } from './part.js';
import { checkStages, composeProcedure, earlierSteps, startChecks, stepDigest } from './plan.js';
import type { ComposedProcedure } from './plan.js';
import { oldPackageCapture, startProblems, stillGoing, waitsFor } from './readiness.js';
import {
  checkRollback,
  composeRollback,
  rollbackNodes,
  rollbackStartProblems,
} from './rollback-plan.js';
import type { ComposedRollback } from './rollback-plan.js';
import { hasDowns, readDowns, rollbackAfter } from './rollback.js';
import type { RollbackRequest, StartAnswer, StartRequest } from './start.js';

// Running procedures in the serving Hub. The database says how far each run got, and is written
// before the Hub acts on it, so this only ever decides the next move from what it reads there: it
// goes on after a restart exactly as it does from one stage to the next.
//
// A stage opens in three moves. The Hub compares the folder with the approval, waits until every
// Node of the stage is Ready and idle, and then, holding the push lock of each, records the stage as
// running and sends it to all of them at once. A running stage is settled from the runs it sent:
// their statuses come from the Agents' reports, never from here.
//
// The end of a Node's pairing stops a run or a rollback from outside, in the transaction that records
// it, so the Hub asks before each move and each push whether the record still says that it runs.
//
// A rollback goes the same way, from its own record: its stages are in the order they roll back, and
// what it sends of each are downs in place of steps.

/** How long the Hub waits for a Node, before a stage starts and while one runs. */
export const defaultNodeLimitMs = 10 * 60_000;

/** How often the Hub looks at a procedure it runs. */
const defaultPollMs = 1000;

export type ProcedureRunnerSettings = {
  readonly database: Database;
  /** The Hub's checkout of the Fleet configuration, or `undefined` when it serves without one. */
  readonly checkout: string | undefined;
  readonly now: () => string;
  readonly pusher: RunPusher;
  /** The folder of the Nodes' push locks. */
  readonly pushLocks: string;
  readonly version: string;
  readonly warn: (message: string) => void;
  /** Tests give a shorter limit, and a clock of their own to measure it by. */
  readonly limitMs?: number;
  readonly pollMs?: number;
  /** Milliseconds on a clock that never goes back, so a correction of the time ends no wait. */
  readonly elapsed?: () => number;
};

export type ProcedureRunner = {
  /** Starts a run under the approval `digest`, and answers before any of it runs. */
  readonly start: (request: StartRequest) => Promise<StartAnswer>;
  /** Starts a rollback of the latest attempt under the approval `digest`, and answers the same way. */
  readonly startRollback: (request: RollbackRequest) => Promise<StartAnswer>;
  /** Goes on with every run a Hub that stopped left going. */
  readonly resume: () => void;
  /** Starts and sends nothing more, and waits a bounded time for the pushes in flight. */
  readonly stop: () => Promise<void>;
};

/** One stage's work for a Node, as the folder has it now. */
type NodeWork = {
  readonly node: NodeIdentity;
  /** The steps, or the downs, of the stage on the Node. */
  readonly steps: readonly ProcedureStepInputs[];
  readonly listed: ComposedProcedure['stages'][number]['nodes'][number]['listed'];
  /** What the Node is sent. A rollout stage plans its part when it sends it, and does not use this. */
  readonly work: () => {
    readonly changes: readonly RunChange[];
    readonly operations: readonly RunOperation[];
  };
};
/** A stage as the folder has it now. */
type StageReading = { readonly nodes: readonly NodeWork[]; readonly rollout?: RolloutReading };
type Unreadable = { readonly reason: string };

type RecordedNodes = ProcedureRunRecord['stages'][number]['nodes'];
type SentNode = Pick<RecordedNodes[number], 'listed' | 'missed' | 'node' | 'part' | 'run'>;

/** The stage of a run or of a rollback that the Hub works on, and what differs between the two. */
type Stage = {
  readonly identity: ProcedureRunIdentity;
  readonly procedure: string;
  /** When the operator gave the approval it is sent under. */
  readonly approvedAt: string;
  readonly index: number;
  readonly name: string;
  /** Whether it is a rollout stage with none after it, which goes on without a Node that is away. */
  readonly last: boolean;
  /** Its Nodes and work as the folder has them now, or why it cannot be sent. */
  readonly read: () => Promise<StageReading | Unreadable>;
  /** The Nodes it has work for, as the database has them now. */
  readonly nodes: () => readonly SentNode[];
  /** Why its work on a Node, which ended, did not complete. */
  readonly describeFailure: (node: NodeIdentity, run: RunRecord) => string;
  /** Says that none of it was sent. */
  readonly notStarted: string;
  /** Says that it did not succeed. */
  readonly failed: string;
};

/** How a move on a stage ended: go on from what the database says now, or stop for a reason. */
type Move = { readonly kind: 'go-on' } | { readonly kind: 'stop'; readonly reason: string };
const goOn: Move = { kind: 'go-on' };
const stopFor = (reason: string): Move => ({ kind: 'stop', reason });

// A detail an Agent reported may end its own sentence.
const sentence = (...clauses: readonly string[]): string =>
  `${clauses.map((clause) => clause.replace(/\.+$/u, '')).join('; ')}.`;

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** The folder can no longer make the plan that was approved. */
const unplannable = (error: unknown): Unreadable => ({
  reason: `The Fleet configuration changed since the approval, and the procedure can no longer be planned: ${withoutSource(messageOf(error))}`,
});

const releaseAll = (locks: ReadonlyMap<NodeIdentity, ExclusiveLock>): void => {
  for (const lock of locks.values()) {
    lock.release();
  }
};

/** The steps of a stage on one Node as the record names them, each with the down a rollback would run. */
function recordedSteps(steps: readonly ProcedureStepInputs[]): RecordedStep[] {
  const downs = downsOf(steps);
  return steps.map((step) => {
    const down = downs.get(step.name);
    return {
      action: step.check === undefined,
      digest: stepDigest(step),
      ...(down !== undefined && { down: stepDigest(down) }),
      name: step.name,
    };
  });
}

/** Nothing of these runs was carried out: the push was refused, never arrived or was withdrawn. */
const neverRan = (run: RunRecord | undefined): boolean =>
  run === undefined || run.outcome === 'refused' || run.outcome === 'withdrawn';

export function procedureRunner(settings: ProcedureRunnerSettings): ProcedureRunner {
  const {
    checkout,
    database,
    elapsed = () => performance.now(),
    limitMs = defaultNodeLimitMs,
    now,
    pollMs = defaultPollMs,
    pusher,
    pushLocks,
    version,
  } = settings;
  const store = procedureStore(database);
  const runs = runStore(database);
  const reports = lastReports(database);
  const connections = agentConnections(database);
  const context = { database, version };
  const inFlight = new Set<Promise<void>>();
  const driven = new Set<ProcedureRunIdentity>();
  const stopping = Promise.withResolvers<void>();
  let stopped = false;
  const isStopped = (): boolean => stopped;
  const goesOn = (identity: ProcedureRunIdentity): boolean =>
    !stopped && store.running().includes(identity);
  const limit = `${String(Math.round(limitMs / 60_000))} minutes`;

  // Waits until the next look, or until the runner stops.
  async function pause(): Promise<void> {
    await within(stopping.promise, pollMs);
  }

  // The Nodes and steps of a stage as the folder has them now, or why the procedure stops there:
  // anything the approval binds has changed, in this stage or in another.
  async function readStage(
    record: ProcedureRunRecord,
    index: number,
  ): Promise<StageReading | Unreadable> {
    const composed = await readApproved(record);
    if ('reason' in composed) {
      return composed;
    }
    const stage = composed.stages[index];
    if (stage === undefined) {
      return { reason: describeChange(record, composed) };
    }
    return {
      nodes: stage.nodes.map(({ listed, node, steps }) => ({
        listed,
        node,
        steps,
        work: () => ({
          changes: plannedChanges(steps),
          operations: stageOperations(networkChecksFor(database, node), steps),
        }),
      })),
      ...(stage.rollout !== undefined && {
        rollout: { follows: stage.follows, stage: stage.rollout, stages: composed.rollouts },
      }),
    };
  }

  // What the Hub reads the folder with, or why it cannot compare it with an approval.
  function sources(
    identity: ProcedureRunIdentity,
  ): { readonly checkout: string; readonly inputs: ReadonlyMap<string, string> } | Unreadable {
    if (checkout === undefined) {
      return {
        reason:
          'The Hub serves without a Fleet configuration, so it cannot compare it with the approval',
      };
    }
    const inputs = store.sealedInputs(identity);
    return inputs === undefined
      ? {
          reason: 'The Hub’s store no longer holds the input values, as after a reset of the store',
        }
      : { checkout, inputs };
  }

  // The procedure of `record` as the folder has it now, or what differs from the approval.
  async function readApproved(record: ProcedureRunRecord): Promise<ComposedProcedure | Unreadable> {
    const from = sources(record.identity);
    if ('reason' in from) {
      return from;
    }
    const { inputs } = from;
    let composed: ComposedProcedure;
    try {
      composed = await composeProcedure(
        { checkout: from.checkout, database },
        {
          from: record.from,
          inputs,
          // What the file says may have changed since the approval, but not what the operator chose.
          onFailure: record.onFailureGiven ? record.onFailure : undefined,
          procedure: record.procedure,
        },
        // The run's own work is in place by now too, which its approval binds as its steps.
        record,
      );
    } catch (error) {
      return unplannable(error);
    }
    return composed.digest === record.digest
      ? composed
      : { reason: describeChange(record, composed) };
  }

  // The downs of a stage as the folder has them now, or why the rollback stops there. A rollback under
  // the approval of a run stops for anything that approval binds, and each for a change of its downs.
  async function readRollbackStage(
    record: RollbackRecord,
    index: number,
  ): Promise<StageReading | Unreadable> {
    const from = sources(record.identity);
    if ('reason' in from) {
      return from;
    }
    const approval = store.approvedBy(record.identity);
    const approved = approval && (await readApproved(approval));
    if (approved !== undefined && 'reason' in approved) {
      return approved;
    }
    let composed: Awaited<ReturnType<typeof readDowns>>;
    try {
      composed = await readDowns(from.checkout, record, from.inputs);
    } catch (error) {
      return unplannable(error);
    }
    const changed = describeDownChange(record, composed);
    if (changed !== undefined) {
      return { reason: changed };
    }
    const { name, nodes } = record.stages[index]!;
    const found = composed.stages.find((stage) => stage.name === name)!;
    const work = nodes
      .filter(({ downs }) => downs.length > 0)
      .map(({ downs, node }) => {
        const { downs: composedDowns } = found.nodes.find((each) => each.node === node)!;
        // In the order approved, which the record and the operations sent share.
        const steps = downs.map(
          (down) => composedDowns.find(({ inputs }) => inputs.name === down.name)!.inputs,
        );
        const operations = downOperations(networkChecksFor(database, node), steps);
        return {
          large: rollbackSizeProblem(name, node, operations),
          listed: [],
          node,
          steps,
          work: () => ({ changes: plannedDowns(steps), operations }),
        };
      });
    const large = work.flatMap((each) => each.large ?? []);
    return large.length > 0 ? { reason: large.join('; ') } : { nodes: work };
  }

  const stageOfRun = (record: ProcedureRunRecord, index: number): Stage => {
    const { identity, procedure, stages, startedAt } = record;
    const { name, nodes, rollout = false } = stages[index]!;
    const recorded = new Map(nodes.map((each) => [each.node, each]));
    return {
      approvedAt: startedAt,
      describeFailure: (node, run) => {
        const { listed, steps } = recorded.get(node)!;
        const hold = networkHold(database, node);
        return listed === undefined
          ? describeNodeFailure(steps, run, hold)
          : describePartFailure(listed, run, hold);
      },
      failed: `Stage ${name} did not succeed`,
      identity,
      index,
      last: rollout && index === stages.length - 1,
      name,
      nodes: () => store.get(identity)!.stages[index]!.nodes,
      notStarted: `Stage ${name} did not start`,
      procedure,
      read: async () => readStage(record, index),
    };
  };

  const stageOfRollback = (record: RollbackRecord, index: number): Stage => {
    const { identity, procedure, stages } = record;
    const { name, nodes } = stages[index]!;
    const downs = new Map(nodes.map((each) => [each.node, each.downs]));
    return {
      approvedAt: (store.approvedBy(identity) ?? record).startedAt,
      describeFailure: (node, run) =>
        describeDownFailure(downs.get(node)!, run, networkHold(database, node)),
      failed: `Stage ${name} was not rolled back`,
      identity,
      index,
      last: false,
      name,
      // The rollback has nothing for a Node where it leaves every step in place.
      nodes: () =>
        store
          .getRollback(identity)!
          .stages[index]!.nodes.filter((each) => each.downs.length > 0)
          .map(({ node, run }) => ({ node, run })),
      notStarted: `Stage ${name} was not rolled back, and none of its downs was sent`,
      procedure,
      read: async () => readRollbackStage(record, index),
    };
  };

  // Why `node` can never be sent the stage, so that waiting for it would serve nothing.
  function cannotSend({ listed, node, steps }: NodeWork, { approvedAt, name: stage }: Stage) {
    const hold = networkHold(database, node);
    // The hold of a change still at work ends with its run, which the stage waits for.
    if (hold !== null && hold.run !== runs.inProgress(node)?.run) {
      return `${node} has a network recovery hold. ${networkDetail(hold)}`;
    }
    // The operator who approved the stage could not have known of it.
    const unknown = runs.unknownOutcome(node);
    if (unknown !== undefined && Date.parse(unknown.endedAt) >= Date.parse(approvedAt)) {
      return `${node} has an unknown outcome, of ${unknown.operation} in run ${unknown.run}. Check ${node} before you start again`;
    }
    return (
      networkProblem(database, node, steps) ?? listedNetworkProblem(database, node, stage, listed)
    );
  }

  // Settles a run of `node` whose push got no answer, so that it cannot keep the Node busy. A lock
  // another pusher holds is left to it: that pusher settles the run itself.
  async function settleUnanswered(node: NodeIdentity): Promise<void> {
    const unanswered = runs.awaiting(node).some(({ outcome }) => outcome === 'unanswered');
    const lock =
      unanswered && connections.readyNodes().has(node) ? takePushLock(pushLocks, node) : undefined;
    if (lock === undefined) {
      return;
    }
    try {
      await settleRuns({ database, now, pusher }, node);
    } finally {
      lock.release();
    }
  }

  // The push lock of each Node that is free to be sent a stage now.
  function lockFree(nodes: readonly NodeIdentity[]): Map<NodeIdentity, ExclusiveLock> {
    const locks = new Map<NodeIdentity, ExclusiveLock>();
    for (const node of nodes) {
      const lock =
        waitsFor(context, node) === undefined ? takePushLock(pushLocks, node) : undefined;
      if (lock !== undefined) {
        locks.set(node, lock);
      }
    }
    return locks;
  }

  // The push locks of the Nodes that are free now, or `undefined` while another pusher, which may only
  // be planning, holds one of theirs.
  function lockIdle(nodes: readonly NodeIdentity[]): Map<NodeIdentity, ExclusiveLock> | undefined {
    const locks = lockFree(nodes);
    if (nodes.every((node) => locks.has(node) || waitsFor(context, node) !== undefined)) {
      return locks;
    }
    releaseAll(locks);
    return undefined;
  }

  // The push locks of every Node, or of none when one is taken or one of them is no longer free.
  function lockAll(nodes: readonly NodeIdentity[]): Map<NodeIdentity, ExclusiveLock> | undefined {
    const locks = lockFree(nodes);
    if (
      locks.size === nodes.length &&
      nodes.every((node) => waitsFor(context, node) === undefined)
    ) {
      return locks;
    }
    releaseAll(locks);
    return undefined;
  }

  // Sends the stage to `nodes` at once, each under its push lock, which this releases.
  async function send(
    { identity, index }: Stage,
    { nodes, rollout }: StageReading,
    locks: ReadonlyMap<NodeIdentity, ExclusiveLock>,
  ): Promise<void> {
    const at = { run: identity, stage: index };
    const sent = await Promise.allSettled(
      nodes.map(async ({ node, work }) => {
        try {
          if (rollout !== undefined && checkout !== undefined) {
            const admit = () => goesOn(identity);
            await sendPart({ admit, checkout, database, now, pusher }, at, rollout, node);
            return;
          }
          const { changes, operations } = work();
          await pusher.pushRun(node, operations, {
            admit: () => goesOn(identity),
            changes,
            procedure: at,
          });
        } finally {
          locks.get(node)?.release();
        }
      }),
    );
    for (const each of sent) {
      if (each.status === 'rejected') {
        throw each.reason;
      }
    }
  }

  // Releases a rollout stage and sends it to the Nodes whose `locks` it holds. The folder may have
  // changed while the stage waited, so it is compared again: what the stage releases is what the
  // approval binds. A Node whose package capture that reading makes old is not Ready for the stage:
  // the last stage goes on without it, as without its other Nodes, and another releases nothing yet.
  async function rollOut(
    stage: Stage,
    locks: ReadonlyMap<NodeIdentity, ExclusiveLock>,
  ): Promise<{ readonly reason: string } | { readonly old: ReadonlyMap<NodeIdentity, string> }> {
    const { identity, index, last } = stage;
    let read: StageReading | Unreadable;
    const old = new Map<NodeIdentity, string>();
    try {
      read = await stage.read();
      if (!('reason' in read) && read.rollout !== undefined && goesOn(identity)) {
        for (const node of locks.keys()) {
          const problem = oldPackageCapture(context, node, read.rollout.stage);
          if (problem !== undefined) {
            old.set(node, problem);
          }
        }
        if (old.size > 0 && !last) {
          releaseAll(locks);
          return { old };
        }
        const without = read.nodes
          .map(({ node }) => node)
          .filter((node) => !locks.has(node) || old.has(node));
        const at = { run: identity, stage: index };
        recordRelease({ database, now }, at, read.rollout.stage, without);
      }
    } catch (error) {
      releaseAll(locks);
      throw error;
    }
    if ('reason' in read || !goesOn(identity)) {
      releaseAll(locks);
      return 'reason' in read ? read : { old: new Map() };
    }
    for (const node of old.keys()) {
      locks.get(node)?.release();
    }
    const nodes = read.nodes.filter(({ node }) => locks.has(node) && !old.has(node));
    await send(stage, { ...read, nodes }, locks);
    return { old: new Map() };
  }

  // The locks a stage opens with, or `undefined` while it still waits. The last stage waits for no Node,
  // only for a push another command has under way to one of them, and not past the limit.
  function lockFor(
    nodes: readonly NodeIdentity[],
    last: boolean,
    allFree: boolean,
    over: boolean,
  ): Map<NodeIdentity, ExclusiveLock> | undefined {
    if (last) {
      return over ? lockFree(nodes) : lockIdle(nodes);
    }
    return allFree ? lockAll(nodes) : undefined;
  }

  // Opens a stage: compares, waits, and sends it to all of its Nodes. Until the stage is recorded as
  // running, none of it has reached any Node.
  async function open(stage: Stage): Promise<Move> {
    const { identity, index, last } = stage;
    store.advance(identity, index, 'waiting');
    const notStarted = (reason: string) => stopFor(`${stage.notStarted}. ${sentence(reason)}`);
    const read = await stage.read();
    if ('reason' in read) {
      return notStarted(read.reason);
    }
    const identities = read.nodes.map(({ node }) => node);
    const began = elapsed();
    // The Nodes whose package capture was old, each until the Hub hears from it again.
    const old = new Map<NodeIdentity, { heardAt: string | undefined; problem: string }>();
    const waitsForCapture = (node: NodeIdentity) => {
      const known = old.get(node);
      return known?.heardAt === reports.get(node)?.heardAt ? known?.problem : undefined;
    };
    while (goesOn(identity)) {
      const time = elapsed();
      const [never] = read.nodes.flatMap((each) => cannotSend(each, stage) ?? []);
      if (never !== undefined) {
        return notStarted(never);
      }
      const waiting = last
        ? []
        : identities.flatMap((node) => waitsFor(context, node) ?? waitsForCapture(node) ?? []);
      const locks = lockFor(identities, last, waiting.length === 0, time - began >= limitMs);
      if (locks !== undefined && read.rollout !== undefined) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one look after another.
        const rolled = await rollOut(stage, locks);
        if ('reason' in rolled) {
          return notStarted(rolled.reason);
        }
        if (rolled.old.size === 0) {
          return goOn;
        }
        for (const [node, problem] of rolled.old) {
          old.set(node, { heardAt: reports.get(node)?.heardAt, problem });
        }
        // oxlint-disable-next-line eslint/no-await-in-loop -- one look after another.
        await pause();
        continue;
      }
      if (locks !== undefined) {
        store.advance(identity, index, 'running');
        // oxlint-disable-next-line eslint/no-await-in-loop -- one look after another.
        await send(stage, read, locks);
        return goOn;
      }
      if (time - began >= limitMs) {
        const why =
          waiting.length > 0 ? waiting : ['another push to one of its Nodes was under way'];
        return notStarted(`The Hub waited ${limit}, and ${why.join('; ')}`);
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- one look after another.
      await Promise.all(identities.map(settleUnanswered));
      // oxlint-disable-next-line eslint/no-await-in-loop -- one look after another.
      await pause();
    }
    return goOn;
  }

  // Settles a running stage from the runs it sent, and sends it to a Node that nothing of it ever
  // reached, as when the Hub died between two pushes. What it remembers here is only how long it has
  // waited, so each wait starts again when the Hub does.
  async function settle(stage: Stage): Promise<Move> {
    const { identity, index, last, name } = stage;
    const away = new Map<RunIdentity, { heardAt: string | undefined; since: number }>();
    const tries = new Map<NodeIdentity, { count: number; next: number }>();
    const began = elapsed();
    let reading: StageReading | undefined;
    // Why the stage cannot be sent to a Node nothing of it reached.
    const unsendable = new Map<NodeIdentity, string>();

    // The last stage leaves a Node it did not reach, or that stayed away, to catch up when it returns.
    const leaveOut = (node: NodeIdentity): void => {
      const named = { procedure: stage.procedure, stage: name };
      finishWithout({ database, now }, { run: identity, stage: index }, named, node);
    };

    // A Node away longer than the limit is given up on, unless the Hub heard from it since.
    const watch = (node: NodeIdentity, run: RunIdentity, time: number): void => {
      const heardAt = reports.get(node)?.heardAt;
      const seen = away.get(run);
      if (connections.readyNodes().has(node)) {
        away.delete(run);
      } else if (seen === undefined || seen.heardAt !== heardAt) {
        away.set(run, { heardAt, since: time });
      } else if (time - seen.since >= limitMs) {
        store.giveUp(run, heardAt, now());
      }
    };

    // Sends the stage again to a Node that never had it, waiting longer after each refusal.
    const sendAgain = async (
      node: NodeIdentity,
      time: number,
      canLeaveOut: boolean,
    ): Promise<void> => {
      if (reading === undefined) {
        const found = await stage.read();
        if ('reason' in found) {
          unsendable.set(node, found.reason);
        } else {
          reading = found;
        }
        // A step may have failed on another Node meanwhile, so the next look decides.
        return;
      }
      const read = reading;
      const planned = { ...read, nodes: read.nodes.filter((each) => each.node === node) };
      const never = planned.nodes.flatMap((each) => cannotSend(each, stage) ?? [])[0];
      if (never !== undefined) {
        unsendable.set(node, never);
        return;
      }
      const tried = tries.get(node) ?? { count: 0, next: began };
      const old = read.rollout && oldPackageCapture(context, node, read.rollout.stage);
      if (old !== undefined) {
        // Old for this reading of the folder. The Node captures for the folder as it is by then.
        reading = undefined;
      }
      const notYet = waitsFor(context, node) ?? old;
      const locks = time >= tried.next && notYet === undefined ? lockAll([node]) : undefined;
      if (locks !== undefined) {
        tries.set(node, { count: tried.count + 1, next: time + pollMs * 2 ** tried.count });
        await send(stage, planned, locks);
      } else if (time - began >= limitMs && canLeaveOut) {
        leaveOut(node);
      } else if (time - began >= limitMs) {
        unsendable.set(
          node,
          `the Hub could not send it to ${node} within ${limit}: ${notYet ?? 'its Agent did not accept it'}`,
        );
      }
    };

    while (goesOn(identity)) {
      const time = elapsed();
      const nodes = stage.nodes();
      const failures: string[] = [];
      const unsent: NodeIdentity[] = [];
      const stuck = new Set<NodeIdentity>();
      const leftOut: NodeIdentity[] = [];
      let going = 0;
      // Whether a Node still at work can no longer succeed: it was given up on, a step failed, or it
      // cannot come to match what the stage lists. The last stage goes on without one it gave up on,
      // unless the Hub already knew of a listed declaration that catch-up could not apply there either.
      let lost = false;
      for (const each of nodes) {
        const { node } = each;
        const run = each.run === undefined ? undefined : runs.get(each.run);
        const problems = (each.part?.problems ?? []).map(({ detail, name: what }) =>
          what === undefined ? detail : `${what} cannot be delivered to ${node}: ${detail}`,
        );
        if (each.missed !== undefined) {
          continue;
        }
        if (problems.length > 0) {
          stuck.add(node);
        }
        if (
          last &&
          !stuck.has(node) &&
          run !== undefined &&
          store.givenUp(run.run) &&
          run.operations.every(({ status }) => status !== 'failed')
        ) {
          leftOut.push(node);
        } else if (run !== undefined && store.givenUp(run.run)) {
          failures.push(
            `${node} went away and did not return within ${limit}, so its outcome is unknown until it reports`,
            ...problems,
          );
        } else if (each.part?.sends === false) {
          failures.push(...problems);
        } else if (run === undefined || neverRan(run)) {
          unsent.push(node);
        } else if (run.endedAt === undefined) {
          going += 1;
          watch(node, run.run, time);
          lost ||=
            (!last && store.givenUp(run.run)) ||
            problems.length > 0 ||
            run.operations.some(({ status }) => status === 'failed');
        } else if (run.operations.some(({ status }) => status !== 'completed')) {
          failures.push(stage.describeFailure(node, run));
        } else {
          failures.push(...problems);
        }
      }
      for (const node of leftOut) {
        leaveOut(node);
      }
      // A stage that failed on one Node is new work for none.
      const failed = lost || failures.length > 0 || unsendable.size > 0;
      const left = unsent.filter((node) => !unsendable.has(node));
      if (going === 0 && (failed || left.length === 0)) {
        const reasons = [
          ...failures,
          ...unsendable.values(),
          ...left.map((node) => `the stage never reached ${node}`),
        ];
        if (reasons.length > 0) {
          // The stage is released, so a last stage's Node that nothing of it reached is behind.
          for (const node of last ? unsent : []) {
            if (!stuck.has(node)) {
              leaveOut(node);
            }
          }
          return stopFor(`${stage.failed}: ${sentence(...reasons)}`);
        }
        store.advance(identity, index, 'completed');
        return goOn;
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- one look after another.
      await Promise.all([
        ...nodes.map(async ({ node }) => settleUnanswered(node)),
        ...(failed
          ? []
          : left.map(async (node) => sendAgain(node, time, last && !stuck.has(node)))),
      ]);
      // oxlint-disable-next-line eslint/no-await-in-loop -- one look after another.
      await pause();
    }
    return goOn;
  }

  // Records that the run of `record` stopped in its stage `index`, with the rollback a failed step
  // starts, and goes on with that.
  function stopRun(record: ProcedureRunRecord, index: number, reason: string): void {
    // The stage as it ended, with the runs it sent.
    const rollback = rollbackAfter(database, store.get(record.identity)!, index);
    if (rollback === undefined) {
      store.stop(record.identity, reason, now());
      return;
    }
    store.stopAndRollBack(record.identity, reason, rollback, now());
    launch(rollback.identity);
  }

  /** A run or a rollback still going, with what its stages are and what its stop comes to. */
  function goingOn(identity: ProcedureRunIdentity) {
    const run = store.get(identity);
    if (run !== undefined) {
      return {
        record: run,
        stageAt: (index: number) => stageOfRun(run, index),
        stop: (index: number, reason: string) => stopRun(run, index, reason),
      };
    }
    const rollback = store.getRollback(identity);
    return (
      rollback && {
        record: rollback,
        // A rollback passes over a stage where it has no down to run.
        stageAt: (index: number) =>
          hasDowns(rollback.stages[index]!) ? stageOfRollback(rollback, index) : undefined,
        stop: (_index: number, reason: string) => store.stop(identity, reason, now()),
      }
    );
  }

  async function drive(identity: ProcedureRunIdentity): Promise<void> {
    while (!isStopped()) {
      const going = goingOn(identity);
      if (going?.record.state !== 'running') {
        return;
      }
      const { stages } = going.record;
      const index = stages.findIndex(({ state }) => state !== 'completed');
      if (index === -1) {
        store.complete(identity, now());
        return;
      }
      const stage = going.stageAt(index);
      if (stage === undefined) {
        store.advance(identity, index, 'completed');
        continue;
      }
      const move =
        stages[index]!.state === 'running'
          ? // oxlint-disable-next-line eslint/no-await-in-loop -- one stage after another.
            await settle(stage)
          : // oxlint-disable-next-line eslint/no-await-in-loop -- one stage after another.
            await open(stage);
      if (move.kind === 'stop') {
        going.stop(index, move.reason);
        return;
      }
    }
  }

  // An outcome the Hub cannot establish stops the procedure, and so does a failure of its own.
  async function carryOut(identity: ProcedureRunIdentity): Promise<void> {
    try {
      await drive(identity);
    } catch (error) {
      if (stopped) {
        return;
      }
      settings.warn(`The Hub failed while it ran a procedure: ${messageOf(error)}`);
      store.stop(identity, `The Hub failed: ${sentence(messageOf(error))}`, now());
    }
  }

  function launch(identity: ProcedureRunIdentity): void {
    // A run started before the Hub took up the ones left going is already driven.
    if (driven.has(identity)) {
      return;
    }
    driven.add(identity);
    const work = (async () => {
      try {
        await carryOut(identity);
      } catch (error) {
        // The run stays recorded as going, and the next Hub to serve goes on with it.
        settings.warn(`The Hub could not record that a procedure stopped: ${messageOf(error)}`);
      }
    })();
    inFlight.add(work);
  }

  // Records a start with `record` and launches it. `recordRaising` can throw with the start recorded,
  // when only its last write of the trust file fails. That start goes on: a later one would be refused
  // while it is going, and its first move brings the file up before anything is sent.
  function recordAndLaunch(identity: ProcedureRunIdentity, record: () => void): void {
    try {
      record();
    } catch (error) {
      if (goingOn(identity) === undefined) {
        throw error;
      }
      settings.warn(
        `The Hub recorded the start of a procedure but could not finish raising its trust count: ${messageOf(error)}`,
      );
    }
    launch(identity);
  }

  // Records a start that `composed` was made for, unless a pairing it says something of has ended since.
  // Another process records the end of a pairing, so the look and the record are one transaction.
  function recordUnlessPairedAgain(
    identity: ProcedureRunIdentity,
    attempt: ProcedureRunIdentity | undefined,
    { machines, nodes }: { machines: readonly RecordedMachine[]; nodes: readonly NodeIdentity[] },
    record: () => void,
  ): StartAnswer {
    recordAndLaunch(identity, () => {
      recordRaising(database, () => {
        const moved =
          machines.some(({ node, pairing }) => (pairingOf(database, node) ?? null) !== pairing) ||
          (attempt !== undefined &&
            undecidedNodes(nodes, attemptWork(database, attempt), machines).length > 0);
        if (!moved) {
          record();
        }
      });
    });
    return goingOn(identity) === undefined
      ? { outcome: 'plan-changed' }
      : { outcome: 'started', run: identity };
  }

  // The answer to a start while a run or a rollback of the same procedure is still going.
  function refusedWhileGoing(procedure: string): StartAnswer | undefined {
    const going = stillGoing(database, procedure);
    return going === undefined ? undefined : { outcome: 'refused', problems: [going] };
  }

  return {
    resume: () => {
      for (const identity of store.running()) {
        launch(identity);
      }
    },
    start: async ({ digest, ...request }) => {
      if (isStopped()) {
        return { outcome: 'stopping' };
      }
      if (checkout === undefined) {
        return { outcome: 'no-fleet' };
      }
      // Before the plan, which what is still going keeps changing.
      const going = refusedWhileGoing(request.procedure);
      if (going !== undefined) {
        return going;
      }
      let composed: ComposedProcedure;
      try {
        composed = await composeProcedure({ checkout, database }, request);
        if (composed.digest !== digest) {
          return { outcome: 'plan-changed' };
        }
        checkStages(database, composed);
      } catch (error) {
        return { detail: messageOf(error), outcome: 'invalid' };
      }
      if (isStopped()) {
        return { outcome: 'stopping' };
      }
      // The checks and the record are one step with no wait between them, so of two starts of one
      // procedure, or that share a Node, only one passes.
      const since = refusedWhileGoing(request.procedure);
      if (since !== undefined) {
        return since;
      }
      // Another run can come and go while the folder is read.
      if (latestRecorded(database, request.procedure) !== composed.after) {
        return { outcome: 'plan-changed' };
      }
      const { mayMiss, nodes: checked } = startChecks(composed);
      const problems = [
        ...describeUndecided(composed.undecided),
        ...startProblems(context, checked, mayMiss),
      ];
      if (problems.length > 0) {
        return { outcome: 'refused', problems };
      }
      const identity = newProcedureRunIdentity();
      const { continues, machines } = composed;
      return recordUnlessPairedAgain(identity, continues, { machines, nodes: checked }, () => {
        store.record(
          {
            digest,
            earlier: earlierSteps(composed.earlier),
            from: request.from,
            identity,
            inputs: Object.fromEntries(request.inputs),
            machines,
            onFailure: composed.onFailure,
            onFailureGiven: request.onFailure !== undefined,
            order: composed.order,
            procedure: request.procedure,
            stages: composed.stages.map(({ name, nodes, rollout }) => ({
              name,
              nodes: nodes.map(({ listed, node, steps }) => ({
                listed: listed.map(({ name: what, text, thing }) => ({ name: what, text, thing })),
                node,
                steps: recordedSteps(steps),
              })),
              rollout: rollout !== undefined,
            })),
          },
          now(),
        );
      });
    },
    startRollback: async ({ digest, machines: choices, procedure }) => {
      if (isStopped()) {
        return { outcome: 'stopping' };
      }
      if (checkout === undefined) {
        return { outcome: 'no-fleet' };
      }
      const going = refusedWhileGoing(procedure);
      if (going !== undefined) {
        return going;
      }
      let composed: ComposedRollback;
      try {
        composed = await composeRollback({ checkout, database }, procedure, choices);
        if (composed.digest !== digest) {
          return { outcome: 'plan-changed' };
        }
        checkRollback(database, composed);
      } catch (error) {
        return { detail: messageOf(error), outcome: 'invalid' };
      }
      if (isStopped()) {
        return { outcome: 'stopping' };
      }
      // As for a run, nothing waits between the checks and the record.
      const since = refusedWhileGoing(procedure);
      if (since !== undefined) {
        return since;
      }
      // A report can settle a down, or a run or rollback can come and go, while the folder is read.
      const { after, attempt, inPlace, machines, stages } = composed;
      if (
        latestRecorded(database, procedure) !== after ||
        canonicalJson(attemptWork(database, attempt).inPlace) !== canonicalJson(inPlace)
      ) {
        return { outcome: 'plan-changed' };
      }
      const problems = [
        ...describeUndecided(composed.undecided),
        ...rollbackStartProblems(context, composed),
      ];
      if (problems.length > 0) {
        return { outcome: 'refused', problems };
      }
      const identity = newProcedureRunIdentity();
      const nodes = rollbackNodes(composed);
      return recordUnlessPairedAgain(identity, attempt, { machines, nodes }, () => {
        store.recordRollback({ attempt, digest, identity, machines, stages }, now());
      });
    },
    stop: async () => {
      stopped = true;
      stopping.resolve();
      // A push that does not end in time is left: the next Hub to serve settles its run.
      await within(Promise.all(inFlight), defaultStopBoundMs);
    },
  };
}
