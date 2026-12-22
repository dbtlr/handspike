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
import { describeChange, describeNodeFailure } from './describe.js';
import {
  checkStages,
  composeProcedure,
  networkProblem,
  plannedChanges,
  stageOperations,
  stepDigest,
} from './plan.js';
import type { ComposedProcedure } from './plan.js';
import { startProblems, waitsFor } from './readiness.js';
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

/** How a move on a stage ended: go on from what the database says now, or stop for a reason. */
type Move = { readonly kind: 'go-on' } | { readonly kind: 'stop'; readonly reason: string };
const goOn: Move = { kind: 'go-on' };
const stopFor = (reason: string): Move => ({ kind: 'stop', reason });

// A detail an Agent reported may end its own sentence.
const sentence = (...clauses: readonly string[]): string =>
  `${clauses.map((clause) => clause.replace(/\.+$/u, '')).join('; ')}.`;

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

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
  ): Promise<{ readonly nodes: StageNodes } | { readonly reason: string }> {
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
      composed = await composeProcedure(checkout, {
        from: record.from,
        inputs,
        procedure: record.procedure,
      });
    } catch (error) {
      // A YAML problem quotes the file from its first line break on. The record outlives the file's
      // text, which can hold a secret, so it keeps only the file, the problem and its place.
      const problem = messageOf(error).replace(/:?\n[^]*$/u, '');
      return {
        reason: `The Fleet configuration changed since the approval, and the procedure can no longer be planned: ${problem}`,
      };
    }
    const stage = composed.stages[index];
    return composed.digest === record.digest && stage !== undefined
      ? { nodes: stage.nodes }
      : { reason: describeChange(record, composed) };
  }

  // Why `node` can never be sent the stage, so that waiting for it would serve nothing.
  function cannotSend({ node, steps }: StageNodes[number]): string | undefined {
    const hold = networkHold(database, node);
    // The hold of a change still at work ends with its run, which the stage waits for.
    if (hold !== null && hold.run !== runs.inProgress(node)?.run) {
      return `${node} has a network recovery hold. ${networkDetail(hold)}`;
    }
    return networkProblem(database, node, steps);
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

  // The push locks of every Node, or of none when one is taken or one of them is no longer free.
  function lockAll(nodes: readonly NodeIdentity[]): Map<NodeIdentity, ExclusiveLock> | undefined {
    const locks = new Map<NodeIdentity, ExclusiveLock>();
    for (const node of nodes) {
      const lock = takePushLock(pushLocks, node);
      if (lock !== undefined) {
        locks.set(node, lock);
      }
    }
    if (
      locks.size === nodes.length &&
      nodes.every((node) => waitsFor(context, node) === undefined)
    ) {
      return locks;
    }
    for (const lock of locks.values()) {
      lock.release();
    }
    return undefined;
  }

  // Sends the stage to `nodes` at once, each under its push lock, which this releases.
  async function send(
    record: ProcedureRunRecord,
    index: number,
    nodes: StageNodes,
    locks: ReadonlyMap<NodeIdentity, ExclusiveLock>,
  ): Promise<void> {
    const sent = await Promise.allSettled(
      nodes.map(async ({ node, steps }) => {
        try {
          await pusher.pushRun(node, stageOperations(database, node, steps), {
            admit: () => !stopped,
            changes: plannedChanges(steps),
            procedure: { run: record.identity, stage: index },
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
    const began = elapsed();
    while (!isStopped()) {
      const time = elapsed();
      const [never] = read.nodes.flatMap((each) => cannotSend(each) ?? []);
      if (never !== undefined) {
        return notStarted(never);
      }
      const waiting = identities.flatMap((node) => waitsFor(context, node) ?? []);
      const locks = waiting.length === 0 ? lockAll(identities) : undefined;
      if (locks !== undefined) {
        store.advance(record.identity, index, 'running');
        // oxlint-disable-next-line eslint/no-await-in-loop -- one look after another.
        await send(record, index, read.nodes, locks);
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
    const { name } = record.stages[index]!;
    const away = new Map<RunIdentity, { heardAt: string | undefined; since: number }>();
    const tries = new Map<NodeIdentity, { count: number; next: number }>();
    const began = elapsed();
    let steps: StageNodes | undefined;
    // Why the stage cannot be sent to a Node nothing of it reached.
    const unsendable = new Map<NodeIdentity, string>();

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
    const sendAgain = async (node: NodeIdentity, time: number): Promise<void> => {
      if (steps === undefined) {
        const read = await readStage(record, index);
        if ('reason' in read) {
          unsendable.set(node, read.reason);
        } else {
          steps = read.nodes;
        }
        // A step may have failed on another Node meanwhile, so the next look decides.
        return;
      }
      const planned = steps.filter((each) => each.node === node);
      const never = planned.flatMap((each) => cannotSend(each) ?? [])[0];
      if (never !== undefined) {
        unsendable.set(node, never);
        return;
      }
      const tried = tries.get(node) ?? { count: 0, next: began };
      const locks =
        time >= tried.next && waitsFor(context, node) === undefined ? lockAll([node]) : undefined;
      if (locks !== undefined) {
        tries.set(node, { count: tried.count + 1, next: time + pollMs * 2 ** tried.count });
        await send(record, index, planned, locks);
      } else if (time - began >= limitMs) {
        unsendable.set(
          node,
          `the Hub could not send it to ${node} within ${limit}: ${waitsFor(context, node) ?? 'its Agent did not accept it'}`,
        );
      }
    };

    while (!isStopped()) {
      const time = elapsed();
      const { nodes } = store.get(record.identity)!.stages[index]!;
      const failures: string[] = [];
      const unsent: NodeIdentity[] = [];
      let going = 0;
      // Whether a Node still at work can no longer succeed: it was given up on, or a step failed.
      let lost = false;
      for (const each of nodes) {
        const { node } = each;
        const run = each.run === undefined ? undefined : runs.get(each.run);
        if (run !== undefined && store.givenUp(run.run)) {
          failures.push(
            `${node} went away and did not return within ${limit}, so its outcome is unknown until it reports`,
          );
        } else if (run === undefined || neverRan(run)) {
          unsent.push(node);
        } else if (run.endedAt === undefined) {
          going += 1;
          watch(node, run.run, time);
          lost ||=
            store.givenUp(run.run) || run.operations.some(({ status }) => status === 'failed');
        } else if (run.operations.some(({ status }) => status !== 'completed')) {
          failures.push(describeNodeFailure(each.steps, run, networkHold(database, node)));
        }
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
          return stopFor(`Stage ${name} did not succeed: ${sentence(...reasons)}`);
        }
        store.advance(record.identity, index, 'completed');
        return goOn;
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- one look after another.
      await Promise.all([
        ...nodes.map(async ({ node }) => settleUnanswered(node)),
        ...(failed ? [] : left.map(async (node) => sendAgain(node, time))),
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
        composed = await composeProcedure(checkout, request);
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
      const problems = startProblems(
        context,
        composed.stages.flatMap(({ nodes }) => nodes.map(({ node }) => node)),
      );
      if (problems.length > 0) {
        return { outcome: 'refused', problems };
      }
      const identity = newProcedureRunIdentity();
      store.record(
        {
          digest,
          from: request.from,
          identity,
          inputs: Object.fromEntries(request.inputs),
          procedure: request.procedure,
          stages: composed.stages.map(({ name, nodes }) => ({
            name,
            nodes: nodes.map(({ node, steps }) => ({
              node,
              steps: steps.map((step) => ({
                action: step.check === undefined,
                digest: stepDigest(step),
                name: step.name,
              })),
            })),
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
