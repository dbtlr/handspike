import type { Database } from 'bun:sqlite';

import { logIdentitySchema, newRunIdentity } from '@handspike/api/identity.js';
import type { LogIdentity, NodeIdentity, RunIdentity } from '@handspike/api/identity.js';
import { statusPath } from '@handspike/api/paths.js';
import { maxRunBytes, runPushSchema } from '@handspike/api/run.js';
import type { RunOperation, RunPush } from '@handspike/api/run.js';
import { agentStatusSchema } from '@handspike/api/status.js';

import { nodeCredentials } from '../database/credentials.js';
import { hubCredentials } from '../database/hub-credentials.js';
import { runStore } from '../database/runs.js';
import type { RunOutcome } from '../database/runs.js';
import { lastReports } from '../database/stores.js';
import { updateStore } from '../database/updates.js';
import { describeUpdate } from '../update/describe.js';
import { callAgent, agentCallTimeoutMs, pushToAgent, withdrawFromAgent } from './agent-client.js';
import type { AgentCallTarget, Fetch } from './agent-client.js';

// Pushing a run to a Node's Agent and settling a push that got no answer (ADR-0044). The Hub
// records the run with every operation pending before it calls, then the outcome of the call. It
// never sends the same push twice: a push that may have reached the Agent and got no answer is
// withdrawn, a few times at once, then again before the next push to that Node, until an answer
// settles it.

/** Why the Hub pushed nothing: it recorded nothing and called nothing. */
export type PushRefusal =
  | { readonly kind: 'not-paired' }
  | { readonly kind: 'no-agent-address' }
  /**
   * The Node's last report names another Agent version than the Hub's, or there is none, or a step
   * that brings the Node to the Hub's version is under way (ADR-0040). `update` says where the
   * steps stand, when they say anything.
   */
  | {
      readonly kind: 'not-at-hub-version';
      readonly agentVersion: string | undefined;
      readonly update?: string;
    }
  /** A run pushed earlier awaits its answer, or its withdrawal is still unanswered. */
  | { readonly kind: 'unanswered-run'; readonly run: RunIdentity }
  /** The operations do not make a run the push can carry. */
  | { readonly kind: 'malformed'; readonly detail: string };

/** What a push came to. */
export type PushResult =
  | { readonly kind: 'not-pushed'; readonly reason: PushRefusal }
  /** The caller's `admit` check said no just before the push: nothing was recorded or called. */
  | { readonly kind: 'not-admitted' }
  | {
      readonly kind: 'pushed';
      readonly run: RunIdentity;
      /** The run's outcome as the Hub records it once the push and any withdrawal ended. */
      readonly outcome: RunOutcome;
    };

export type RunPusherSettings = {
  readonly database: Database;
  /** The Hub's own version: it pushes only to an Agent whose last report names it. */
  readonly version: string;
  /** The Hub's time, an instant in `toISOString` form. */
  readonly now: () => string;
  readonly fetch?: Fetch;
  readonly timeoutMs?: number;
  /** How many times a push that got no answer is withdrawn at once, before the next push. */
  readonly withdrawAttempts?: number;
  /** The wait before the second such withdrawal, doubling before each one after it. */
  readonly withdrawDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
};

export type PushOptions = {
  readonly sudoPassword?: string;
  /**
   * Called with the run's identity once the push is found ready and before the run is recorded
   * pending, so a caller can record that the Node is behind before any run of the push exists
   * (ADR-0031). Never called when nothing is pushed.
   */
  readonly onRecording?: (run: RunIdentity) => void;
  /**
   * Asked once the push is found ready, just before `onRecording`: when it answers false, the Hub
   * records nothing and calls nothing, since the caller can no longer see the push through, as a
   * Hub that started to stop cannot.
   */
  readonly admit?: () => boolean;
};

export type RunPusher = {
  /**
   * Pushes `operations` to `node` as a new run, once. First it withdraws every run of the Node
   * whose push is unanswered. It pushes only to a paired Node with an Agent address, whose last
   * report names the Hub's version, with no step under way that brings it there, and which has no
   * run whose push awaits an answer; otherwise it gives the reason and records nothing.
   */
  pushRun: (
    node: NodeIdentity,
    operations: readonly RunOperation[],
    options?: PushOptions,
  ) => Promise<PushResult>;
  /** Withdraws each run of `node` whose push is unanswered, once each, and records the answers. */
  withdrawUnanswered: (node: NodeIdentity) => Promise<void>;
};

/** How many times a push that got no answer is withdrawn at once. */
export const defaultWithdrawAttempts = 3;

/** The wait before the second withdrawal of a push that got no answer, doubling after. */
export const defaultWithdrawDelayMs = 1000;

export function runPusher({
  database,
  fetch = globalThis.fetch,
  now,
  sleep = Bun.sleep,
  timeoutMs = agentCallTimeoutMs,
  version,
  withdrawAttempts = defaultWithdrawAttempts,
  withdrawDelayMs = defaultWithdrawDelayMs,
}: RunPusherSettings): RunPusher {
  const runs = runStore(database);
  const nodes = nodeCredentials(database);
  const credentials = hubCredentials(database);
  const reports = lastReports(database);
  const updates = updateStore(database);
  const currentLog = database.query<{ log: string }, [string]>(
    'SELECT log FROM node_log WHERE node = ? ORDER BY heard DESC LIMIT 1',
  );

  // Where to reach the Node's Agent, or why the Hub cannot.
  function targetFor(node: NodeIdentity): AgentCallTarget | PushRefusal {
    const paired = nodes.node(node);
    const credential = credentials.get(node);
    if (paired === undefined || paired.revokedAt !== undefined || credential === undefined) {
      return { kind: 'not-paired' };
    }
    if (paired.agentOrigin === undefined) {
      return { kind: 'no-agent-address' };
    }
    return { agentOrigin: paired.agentOrigin, credential, fetch, timeoutMs, version };
  }

  const logOf = (node: NodeIdentity): LogIdentity | undefined => {
    const row = currentLog.get(node);
    return row === null ? undefined : logIdentitySchema.parse(row.log);
  };

  // Withdraws `run` once and records the answer; the run stays unanswered when none came.
  async function withdrawOnce(
    target: AgentCallTarget,
    node: NodeIdentity,
    run: RunIdentity,
    log: LogIdentity,
  ): Promise<void> {
    const outcome = await withdrawFromAgent(target, { log, run });
    switch (outcome.kind) {
      case 'accepted': {
        runs.recordAccepted(node, run, outcome.entry, 'withdrawal', now());
        return;
      }
      case 'withdrawn': {
        runs.recordWithdrawn(node, run, outcome.entry, now());
        return;
      }
      case 'log_changed': {
        // The Agent's current log is not the one the Hub holds, so its current log holds no
        // acceptance of the run, and a push of it is never sent again. The Agent did not search
        // its earlier log, so the record does not say it never accepted the run.
        runs.recordWithdrawn(node, run, undefined, now());
        return;
      }
      default:
    }
  }

  // Withdraws each run that awaits an answer once. The Node's address and credential are read
  // afresh for each call, so a Node revoked or paired again meanwhile gets no call with the old ones.
  async function withdrawAll(node: NodeIdentity): Promise<void> {
    for (const { outcome, run } of runs.awaiting(node)) {
      const target = targetFor(node);
      const log = logOf(node) ?? runs.get(run)?.log;
      if ('kind' in target) {
        return;
      }
      if (outcome === 'unanswered' && log !== undefined) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- the Agent serves one call at a time.
        await withdrawOnce(target, node, run, log);
      }
    }
  }

  // Withdraws a push that got no answer, up to `withdrawAttempts` times, until it is settled.
  async function settleUnanswered(node: NodeIdentity, run: RunIdentity): Promise<void> {
    let delay = withdrawDelayMs;
    for (let attempt = 0; attempt < withdrawAttempts; attempt += 1) {
      // Checked before the wait too, so a run the last withdrawal settled returns at once.
      if (runs.get(run)?.outcome !== 'unanswered') {
        return;
      }
      if (attempt > 0) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each withdrawal follows the last.
        await sleep(delay);
        delay *= 2;
      }
      // Checked after the wait: a report may have settled the run meanwhile.
      if (runs.get(run)?.outcome !== 'unanswered') {
        return;
      }
      // Read afresh for each attempt, as `withdrawAll` does.
      const target = targetFor(node);
      if ('kind' in target) {
        return;
      }
      const log = logOf(node) ?? runs.get(run)?.log;
      if (log !== undefined) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each withdrawal follows the last.
        await withdrawOnce(target, node, run, log);
      }
    }
  }

  // Checks the push before anything is recorded: the Node is reachable and at the Hub's version,
  // no step that brings it there is under way, nothing awaits an answer, and the run fits the call.
  // The update runner records a step as under way under the same push lock the caller holds.
  function readyPush(
    node: NodeIdentity,
    operations: readonly RunOperation[],
    sudoPassword?: string,
  ): { push: RunPush } | PushRefusal {
    const reported = reports.get(node)?.versions.agent;
    const log = logOf(node);
    const update = updates.get(node);
    const underWay = update?.state === 'step-1' || update?.state === 'step-2';
    if (reported !== version || log === undefined || underWay) {
      const described = describeUpdate(update, version);
      return {
        agentVersion: reported,
        kind: 'not-at-hub-version',
        ...(described === undefined ? {} : { update: described }),
      };
    }
    const [waiting] = runs.awaiting(node);
    if (waiting !== undefined) {
      return { kind: 'unanswered-run', run: waiting.run };
    }
    const parsed = runPushSchema.safeParse({
      log,
      operations,
      run: newRunIdentity(),
      ...(sudoPassword === undefined ? {} : { sudoPassword }),
    });
    if (!parsed.success) {
      return { detail: parsed.error.issues[0]?.message ?? 'Not a run.', kind: 'malformed' };
    }
    if (Buffer.byteLength(JSON.stringify(parsed.data)) > maxRunBytes) {
      return { detail: `The push is larger than ${maxRunBytes} bytes.`, kind: 'malformed' };
    }
    return { push: parsed.data };
  }

  return {
    pushRun: async (node, operations, options = {}) => {
      const reachable = targetFor(node);
      if ('kind' in reachable) {
        return { kind: 'not-pushed', reason: reachable };
      }
      await withdrawAll(node);
      // Read again: the Node may have been revoked, or its address or credential changed, while
      // the Hub waited on the withdrawals.
      const target = targetFor(node);
      if ('kind' in target) {
        return { kind: 'not-pushed', reason: target };
      }
      if (options.sudoPassword !== undefined) {
        const reply = await callAgent(target, statusPath, { method: 'GET' });
        const status =
          reply.kind === 'answer' && reply.status === 200
            ? agentStatusSchema.safeParse(reply.body).data
            : undefined;
        const current = targetFor(node);
        if ('kind' in current) {
          return { kind: 'not-pushed', reason: current };
        }
        if (
          !status?.sudo ||
          status.node !== node ||
          status.version !== version ||
          current.credential !== target.credential ||
          current.agentOrigin !== target.agentOrigin
        ) {
          return {
            kind: 'not-pushed',
            reason: {
              detail:
                'The Agent did not confirm support for sudo on this Node. Update the Agent and plan again.',
              kind: 'malformed',
            },
          };
        }
      }
      const ready = readyPush(node, operations, options.sudoPassword);
      if (!('push' in ready)) {
        return { kind: 'not-pushed', reason: ready };
      }
      const { push } = ready;
      if (options.admit?.() === false) {
        return { kind: 'not-admitted' };
      }
      options.onRecording?.(push.run);
      runs.recordPending(
        node,
        push.run,
        push.log,
        push.operations,
        now(),
        push.sudoPassword !== undefined,
      );
      const outcome = await pushToAgent(target, push);
      switch (outcome.kind) {
        case 'accepted': {
          runs.recordAccepted(node, push.run, outcome.entry, 'push', now());
          break;
        }
        case 'refused': {
          runs.recordRefused(
            push.run,
            outcome.code,
            `The Agent refused the run with ${outcome.code}, so none of it was carried out.`,
            now(),
          );
          break;
        }
        case 'not-reached': {
          runs.recordRefused(
            push.run,
            outcome.reason,
            `The push never reached the Agent, so none of the run was carried out: ${outcome.reason}.`,
            now(),
          );
          break;
        }
        case 'no-answer': {
          runs.recordUnanswered(push.run, now());
          await settleUnanswered(node, push.run);
          break;
        }
        default:
      }
      return { kind: 'pushed', outcome: runs.get(push.run)?.outcome ?? 'pending', run: push.run };
    },
    withdrawUnanswered: async (node) => {
      await withdrawAll(node);
    },
  };
}
