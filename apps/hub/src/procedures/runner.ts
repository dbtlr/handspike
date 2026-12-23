import type { Database } from 'bun:sqlite';

import type { NodeIdentity, RunIdentity } from '@handspike/api/identity.js';
import type { ExclusiveLock } from '@handspike/service/exclusive-lock.js';

import { settleRuns } from '../apply/apply.js';
import { defaultStopBoundMs, within } from '../apply/finisher.js';
import { takePushLock } from '../apply/push-lock.js';
import { agentConnections } from '../database/agent-connections.js';
import { networkDetail, networkHold } from '../database/network-hold.js';
import { newProcedureRunIdentity, procedureStore } from '../database/procedures.js';
import type { ProcedureRunIdentity, ProcedureRunRecord } from '../database/procedures.js';
import { runStore } from '../database/runs.js';
import type { RunRecord } from '../database/runs.js';
import { lastReports } from '../database/stores.js';
import type { RunPusher } from '../runs/push.js';
import {
  describeChange,
  describeNodeFailure,
  describePartFailure,
  withoutSource,
} from './describe.js';
import { listedNetworkProblem } from './listed.js';
import { networkProblem, plannedChanges, stageOperations } from './operations.js';
import { finishWithout, recordRelease, sendPart } from './part.js';
import type { RolloutReading } from './part.js';
import { checkStages, composeProcedure, earlierSteps, startChecks, stepDigest } from './plan.js';
import type { ComposedProcedure } from './plan.js';
import { oldPackageCapture, startProblems, waitsFor } from './readiness.js';
import type { StartAnswer, StartRequest } from './start.js';

// Running procedures in the serving Hub. The database says how far each run got, and is written
// before the Hub acts on it, so this only ever decides the next move from what it reads there: it
// goes on after a restart exactly as it does from one stage to the next.
//
// A stage opens in three moves. The Hub compares the folder with the approval, waits until every
// Node of the stage is Ready and idle, and then, holding the push lock of each, records the stage as
// running and sends it to all of them at once. A running stage is settled from the runs it sent:
// their statuses come from the Agents' reports, never from here.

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
  /** Goes on with every run a Hub that stopped left going. */
  readonly resume: () => void;
  /** Starts and sends nothing more, and waits a bounded time for the pushes in flight. */
  readonly stop: () => Promise<void>;
};

type StageNodes = ComposedProcedure['stages'][number]['nodes'];
/** A stage as the folder has it now. */
type StageReading = { readonly nodes: StageNodes; readonly rollout?: RolloutReading };

/** How a move on a stage ended: go on from what the database says now, or stop for a reason. */
type Move = { readonly kind: 'go-on' } | { readonly kind: 'stop'; readonly reason: string };
const goOn: Move = { kind: 'go-on' };
const stopFor = (reason: string): Move => ({ kind: 'stop', reason });

// A detail an Agent reported may end its own sentence.
const sentence = (...clauses: readonly string[]): string =>
  `${clauses.map((clause) => clause.replace(/\.+$/u, '')).join('; ')}.`;

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const releaseAll = (locks: ReadonlyMap<NodeIdentity, ExclusiveLock>): void => {
  for (const lock of locks.values()) {
    lock.release();
  }
};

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
  ): Promise<StageReading | { readonly reason: string }> {
    if (checkout === undefined) {
      return {
        reason:
          'The Hub serves without a Fleet configuration, so it cannot compare it with the approval',
      };
    }
    const inputs = store.sealedInputs(record.identity);
    if (inputs === undefined) {
      return {
        reason: 'The Hub’s store no longer holds the input values, as after a reset of the store',
      };
    }
    let composed: ComposedProcedure;
    try {
      composed = await composeProcedure(
        { checkout, database },
        {
          from: record.from,
          inputs,
          // What the file says may have changed since the approval, but not what the operator chose.
          onFailure: record.onFailureGiven ? record.onFailure : undefined,
          procedure: record.procedure,
        },
        // The run's own work is in place by now too, which its approval binds as its steps.
        record.earlier,
      );
    } catch (error) {
      const problem = withoutSource(messageOf(error));
      return {
        reason: `The Fleet configuration changed since the approval, and the procedure can no longer be planned: ${problem}`,
      };
    }
    const stage = composed.stages[index];
    return composed.digest === record.digest && stage !== undefined
      ? {
          nodes: stage.nodes,
          ...(stage.rollout !== undefined && {
            rollout: {
              follows: stage.follows,
              stage: stage.rollout,
              stages: composed.rollouts,
            },
          }),
        }
      : { reason: describeChange(record, composed) };
  }

  // Why `node` can never be sent the stage, so that waiting for it would serve nothing.
  function cannotSend({ listed, node, steps }: StageNodes[number], stage: string) {
    const hold = networkHold(database, node);
    // The hold of a change still at work ends with its run, which the stage waits for.
    if (hold !== null && hold.run !== runs.inProgress(node)?.run) {
      return `${node} has a network recovery hold. ${networkDetail(hold)}`;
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
    record: ProcedureRunRecord,
    index: number,
    { nodes, rollout }: StageReading,
    locks: ReadonlyMap<NodeIdentity, ExclusiveLock>,
  ): Promise<void> {
    const at = { run: record.identity, stage: index };
    const sent = await Promise.allSettled(
      nodes.map(async ({ node, steps }) => {
        try {
          if (rollout !== undefined && checkout !== undefined) {
            const admit = () => !stopped;
            await sendPart({ admit, checkout, database, now, pusher }, at, rollout, node);
            return;
          }
          await pusher.pushRun(node, stageOperations(database, node, steps), {
            admit: () => !stopped,
            changes: plannedChanges(steps),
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
    record: ProcedureRunRecord,
    index: number,
    locks: ReadonlyMap<NodeIdentity, ExclusiveLock>,
    last: boolean,
  ): Promise<{ readonly reason: string } | { readonly old: ReadonlyMap<NodeIdentity, string> }> {
    let read: Awaited<ReturnType<typeof readStage>>;
    const old = new Map<NodeIdentity, string>();
    try {
      read = await readStage(record, index);
      if (!('reason' in read) && read.rollout !== undefined && !isStopped()) {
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
        const at = { run: record.identity, stage: index };
        recordRelease({ database, now }, at, read.rollout.stage, without);
      }
    } catch (error) {
      releaseAll(locks);
      throw error;
    }
    if ('reason' in read || isStopped()) {
      releaseAll(locks);
      return 'reason' in read ? read : { old: new Map() };
    }
    for (const node of old.keys()) {
      locks.get(node)?.release();
    }
    const nodes = read.nodes.filter(({ node }) => locks.has(node) && !old.has(node));
    await send(record, index, { ...read, nodes }, locks);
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
  async function open(record: ProcedureRunRecord, index: number): Promise<Move> {
    store.advance(record.identity, index, 'waiting');
    const { name } = record.stages[index]!;
    const notStarted = (reason: string) =>
      stopFor(`Stage ${name} did not start. ${sentence(reason)}`);
    const read = await readStage(record, index);
    if ('reason' in read) {
      return notStarted(read.reason);
    }
    const identities = read.nodes.map(({ node }) => node);
    const last = read.rollout !== undefined && index === record.stages.length - 1;
    const began = elapsed();
    // The Nodes whose package capture was old, each until the Hub hears from it again.
    const old = new Map<NodeIdentity, { heardAt: string | undefined; problem: string }>();
    const waitsForCapture = (node: NodeIdentity) => {
      const known = old.get(node);
      return known?.heardAt === reports.get(node)?.heardAt ? known?.problem : undefined;
    };
    while (!isStopped()) {
      const time = elapsed();
      const [never] = read.nodes.flatMap((each) => cannotSend(each, name) ?? []);
      if (never !== undefined) {
        return notStarted(never);
      }
      const waiting = last
        ? []
        : identities.flatMap((node) => waitsFor(context, node) ?? waitsForCapture(node) ?? []);
      const locks = lockFor(identities, last, waiting.length === 0, time - began >= limitMs);
      if (locks !== undefined && read.rollout !== undefined) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one look after another.
        const rolled = await rollOut(record, index, locks, last);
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
        store.advance(record.identity, index, 'running');
        // oxlint-disable-next-line eslint/no-await-in-loop -- one look after another.
        await send(record, index, read, locks);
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
  async function settle(record: ProcedureRunRecord, index: number): Promise<Move> {
    const { name, rollout = false } = record.stages[index]!;
    const last = rollout && index === record.stages.length - 1;
    const away = new Map<RunIdentity, { heardAt: string | undefined; since: number }>();
    const tries = new Map<NodeIdentity, { count: number; next: number }>();
    const began = elapsed();
    let reading: StageReading | undefined;
    // Why the stage cannot be sent to a Node nothing of it reached.
    const unsendable = new Map<NodeIdentity, string>();

    // The last stage leaves a Node it did not reach, or that stayed away, to catch up when it returns.
    const leaveOut = (node: NodeIdentity): void => {
      const stage = { procedure: record.procedure, stage: name };
      finishWithout({ database, now }, { run: record.identity, stage: index }, stage, node);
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
        const found = await readStage(record, index);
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
      const never = planned.nodes.flatMap((each) => cannotSend(each, name) ?? [])[0];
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
        await send(record, index, planned, locks);
      } else if (time - began >= limitMs && canLeaveOut) {
        leaveOut(node);
      } else if (time - began >= limitMs) {
        unsendable.set(
          node,
          `the Hub could not send it to ${node} within ${limit}: ${notYet ?? 'its Agent did not accept it'}`,
        );
      }
    };

    while (!isStopped()) {
      const time = elapsed();
      const { nodes } = store.get(record.identity)!.stages[index]!;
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
        const hold = networkHold(database, node);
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
          failures.push(
            each.listed === undefined
              ? describeNodeFailure(each.steps, run, hold)
              : describePartFailure(each.listed, run, hold),
          );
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
          return stopFor(`Stage ${name} did not succeed: ${sentence(...reasons)}`);
        }
        store.advance(record.identity, index, 'completed');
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

  async function drive(identity: ProcedureRunIdentity): Promise<void> {
    while (!isStopped()) {
      const record = store.get(identity);
      if (record?.state !== 'running') {
        return;
      }
      const index = record.stages.findIndex(({ state }) => state !== 'completed');
      if (index === -1) {
        store.complete(identity, now());
        return;
      }
      const move =
        record.stages[index]!.state === 'running'
          ? // oxlint-disable-next-line eslint/no-await-in-loop -- one stage after another.
            await settle(record, index)
          : // oxlint-disable-next-line eslint/no-await-in-loop -- one stage after another.
            await open(record, index);
      if (move.kind === 'stop') {
        store.stop(identity, move.reason, now());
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
      // The checks and the record are one step with no wait between them, so of two starts that
      // share a Node only one passes.
      const { mayMiss, nodes: checked } = startChecks(composed);
      const problems = startProblems(context, checked, mayMiss);
      if (problems.length > 0) {
        return { outcome: 'refused', problems };
      }
      const identity = newProcedureRunIdentity();
      store.record(
        {
          digest,
          earlier: earlierSteps(composed.earlier),
          from: request.from,
          identity,
          inputs: Object.fromEntries(request.inputs),
          onFailure: composed.onFailure,
          onFailureGiven: request.onFailure !== undefined,
          procedure: request.procedure,
          stages: composed.stages.map(({ name, nodes, rollout }) => ({
            name,
            nodes: nodes.map(({ listed, node, steps }) => ({
              listed: listed.map(({ name: what, text, thing }) => ({ name: what, text, thing })),
              node,
              steps: steps.map((step) => ({
                action: step.check === undefined,
                digest: stepDigest(step),
                name: step.name,
              })),
            })),
            rollout: rollout !== undefined,
          })),
        },
        now(),
      );
      launch(identity);
      return { outcome: 'started', run: identity };
    },
    stop: async () => {
      stopped = true;
      stopping.resolve();
      // A push that does not end in time is left: the next Hub to serve settles its run.
      await within(Promise.all(inFlight), defaultStopBoundMs);
    },
  };
}
