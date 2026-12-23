import type { Database } from 'bun:sqlite';

import type { CredentialHash } from '@handspike/api/credential.js';
import { logIdentitySchema, newRunIdentity } from '@handspike/api/identity.js';
import type { LogIdentity, NodeIdentity, RunIdentity } from '@handspike/api/identity.js';
import { maxRunBytes, runPushSchema } from '@handspike/api/run.js';
import type { RunOperation, RunPush } from '@handspike/api/run.js';
import type { AgentCalls } from '@handspike/service/hub-connections.js';

import { nodeCredentials } from '../database/credentials.js';
import { hubCredentials } from '../database/hub-credentials.js';
import { networkDetail, networkHold } from '../database/network-hold.js';
import { pairingOf } from '../database/pairing.js';
import type { ProcedureStageRef } from '../database/procedures.js';
import { runStore } from '../database/runs.js';
import type { RunChange, RunOutcome } from '../database/runs.js';
import { lastReports } from '../database/stores.js';
import { updateStore } from '../database/updates.js';
import { needRaise, recordRaising } from '../store/state.js';
import { describeUpdate } from '../update/describe.js';
import {
  agentCallTimeoutMs,
  pushToAgent,
  statusOfAgent,
  withdrawFromAgent,
} from './agent-client.js';
import type { ConnectionTarget, PushCallOutcome } from './agent-client.js';

// Pushing a run to a Node's Agent over its Agent connection and settling a push that got no answer.
// The Hub records the run with every operation pending before it calls, then
// the outcome of the call. A push to a Node with no connection open for calls never reached the
// Agent, and is recorded refused. The Hub never sends the same push twice: a push that may have
// reached the Agent and got no answer is withdrawn, a few times at once, then again before the
// next push to that Node, until an answer settles it.

/** Why the Hub pushed nothing: it recorded nothing and called nothing. */
export type PushRefusal =
  | { readonly kind: 'not-paired' }
  /**
   * The Node's last report names another Agent version than the Hub's, or there is none, or its
   * Agent connection names another version, or a step that brings the Node to the Hub's version is
   * under way. `agentVersion` is the connection's version when it differs,
   * else the report's. `update` says where the steps stand, when they say anything.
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
  /**
   * The Hub's own version: it pushes only to an Agent whose last report, and Agent connection when
   * it has one, name it.
   */
  readonly version: string;
  /** The Hub's time, an instant in `toISOString` form. */
  readonly now: () => string;
  /** The Hub's Agent connections, which every call to an Agent travels over. */
  readonly calls: AgentCalls;
  /** The wait for each call's answer: `agentCallTimeoutMs` unless a test shortens it. */
  readonly timeoutMs?: number;
  /** How many times a push that got no answer is withdrawn at once, before the next push. */
  readonly withdrawAttempts?: number;
  /** The wait before the second such withdrawal, doubling before each one after it. */
  readonly withdrawDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
};

export type PushOptions = {
  readonly sudoPassword?: string;
  /** Whether the run may act as root without a password, so completing work clears its need for sudo. */
  readonly authorized?: boolean;
  /** The changes the run carries out, logged with the run when it is recorded. */
  readonly changes?: readonly RunChange[];
  /** The stage of a procedure run whose work on the Node this run is, recorded with it. */
  readonly procedure?: ProcedureStageRef;
  /**
   * Called with the run's identity once the push is found ready, in the transaction that records the
   * run pending, so a caller can record that the Node is behind together with the run. Never called
   * when nothing is pushed.
   */
  readonly onRecording?: (run: RunIdentity) => void;
  /**
   * Asked once the push is found ready, in the transaction that records the run: when it answers
   * false, the Hub records nothing and calls nothing, since the caller can no longer see the push
   * through, as a Hub that started to stop cannot, or no longer may, as once the pairing it came
   * under has ended.
   */
  readonly admit?: () => boolean;
};

export type RunPusher = {
  /**
   * Pushes `operations` to `node` as a new run, once. First it withdraws every run of the Node
   * whose push is unanswered. It pushes only to a paired Node whose last report, and Agent
   * connection when it has one, name the Hub's version, with no step under way that brings it
   * there, and which has no run whose push awaits an answer; otherwise it gives the reason and
   * records nothing. A push that carries a sudo password goes only to an Agent whose status call
   * confirms sudo, its Node, and the Hub's version, and whose pairing did not change meanwhile;
   * when that status call finds no connection open for calls, the push is recorded as one that
   * never reached the Agent, and nothing is sent.
   */
  pushRun: (
    node: NodeIdentity,
    operations: readonly RunOperation[],
    options?: PushOptions,
  ) => Promise<PushResult>;
  /** Withdraws each run of `node` whose push is unanswered, once each, and records the answers. */
  withdrawUnanswered: (node: NodeIdentity) => Promise<void>;
};

// `text` with every occurrence of `secret` cut out, when there is one.
const withoutSecret = (text: string, secret: string | undefined): string =>
  secret === undefined || secret === '' ? text : text.replaceAll(secret, '…');

/** How many times a push that got no answer is withdrawn at once. */
export const defaultWithdrawAttempts = 3;

/** The wait before the second withdrawal of a push that got no answer, doubling after. */
export const defaultWithdrawDelayMs = 1000;

export function runPusher({
  calls,
  database,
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

  // The Node's Agent to call over its connection, with the Hub credential of the pairing it is
  // called under, which says whether the pairing changed between two reads; or `not-paired` for a
  // Node not paired, revoked, or to pair again. The credential goes into no call: the connection
  // presented it in its `hello`.
  function targetFor(
    node: NodeIdentity,
  ): { readonly target: ConnectionTarget; readonly pairing: string } | PushRefusal {
    const paired = nodes.node(node);
    const credential = credentials.get(node);
    if (paired === undefined || paired.revokedAt !== undefined || credential === undefined) {
      return { kind: 'not-paired' };
    }
    return { pairing: credential, target: { calls, node, timeoutMs } };
  }

  const logOf = (node: NodeIdentity): LogIdentity | undefined => {
    const row = currentLog.get(node);
    return row === null ? undefined : logIdentitySchema.parse(row.log);
  };

  // Withdraws `run` once and records the answer; the run stays unanswered when none came.
  async function withdrawOnce(
    target: ConnectionTarget,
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

  // Withdraws each run that awaits an answer once. The pairing is read afresh for each call, so a
  // Node revoked meanwhile gets no call; the connection itself closes once the Hub no longer accepts
  // the credential it was opened with, so a Node paired again gets no call on the old one.
  async function withdrawAll(node: NodeIdentity): Promise<void> {
    for (const { outcome, run } of runs.awaiting(node)) {
      const reachable = targetFor(node);
      const log = logOf(node) ?? runs.get(run)?.log;
      if ('kind' in reachable) {
        return;
      }
      if (outcome === 'unanswered' && log !== undefined) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- the Agent serves one call at a time.
        await withdrawOnce(reachable.target, node, run, log);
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
      const reachable = targetFor(node);
      if ('kind' in reachable) {
        return;
      }
      const log = logOf(node) ?? runs.get(run)?.log;
      if (log !== undefined) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each withdrawal follows the last.
        await withdrawOnce(reachable.target, node, run, log);
      }
    }
  }

  // Checks the push before anything is recorded: the Node's last report and its Agent connection,
  // when it has one, name the Hub's version, no step that brings it there is under way, nothing
  // awaits an answer, and the run fits the call. A Node with no connection open for calls passes:
  // its push never reaches the Agent, and is recorded refused. The update runner records a step as
  // under way under the same push lock the caller holds.
  function readyPush(
    node: NodeIdentity,
    operations: readonly RunOperation[],
    sudoPassword?: string,
  ): { push: RunPush } | PushRefusal {
    const hold = networkHold(database, node);
    if (hold) {
      return { detail: networkDetail(hold), kind: 'malformed' };
    }
    const reported = reports.get(node)?.versions.agent;
    const connected = calls.agentVersion(node);
    const log = logOf(node);
    const update = updates.get(node);
    const underWay = update?.state === 'step-1' || update?.state === 'step-2';
    const connectedElsewhere = connected !== undefined && connected !== version;
    if (reported !== version || connectedElsewhere || log === undefined || underWay) {
      const described = describeUpdate(update, version);
      return {
        agentVersion: connectedElsewhere ? connected : reported,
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
      const hold = networkHold(database, node);
      if (hold) {
        return { kind: 'not-pushed', reason: { detail: networkDetail(hold), kind: 'malformed' } };
      }
      const reachable = targetFor(node);
      if ('kind' in reachable) {
        return { kind: 'not-pushed', reason: reachable };
      }
      await withdrawAll(node);
      // Read again: the Node may have been revoked or paired again while the Hub waited on the
      // withdrawals.
      const current = targetFor(node);
      if ('kind' in current) {
        return { kind: 'not-pushed', reason: current };
      }
      const { target } = current;
      // Set when the status call found no connection open for calls: the push is then recorded as
      // one that never reached the Agent, and is not sent, since no Agent confirmed sudo.
      let unreached: PushCallOutcome | undefined;
      if (options.sudoPassword !== undefined) {
        const status = await statusOfAgent(target);
        const after = targetFor(node);
        if ('kind' in after) {
          return { kind: 'not-pushed', reason: after };
        }
        if (
          status === undefined &&
          !calls.openForCalls(node) &&
          after.pairing === current.pairing
        ) {
          unreached = {
            kind: 'not-reached',
            reason: "The Node's Agent connection is not open for calls.",
          };
        } else if (
          status?.sudo !== true ||
          status.node !== node ||
          status.version !== version ||
          after.pairing !== current.pairing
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
      // The pairing the run is recorded under. The connection of a later one never carries it.
      let pairing: CredentialHash | undefined;
      let admitted: boolean;
      try {
        admitted = recordRaising(database, () => {
          pairing = pairingOf(database, node);
          if (pairing === undefined || options.admit?.() === false) {
            return false;
          }
          // Before the caller's own record, so that it is made once.
          needRaise(database);
          options.onRecording?.(push.run);
          runs.recordPending(
            node,
            push.run,
            push.log,
            push.operations,
            now(),
            push.sudoPassword !== undefined || options.authorized === true,
            options.changes,
            options.procedure,
          );
          return true;
        });
      } catch (error) {
        // The run may be recorded although this throws, as `recordRaising` says. Nothing was sent, so
        // it must not stay pending, which would keep the Node busy. No record is no change.
        try {
          runs.recordRefused(
            push.run,
            'the Hub could not finish recording the push',
            'The Hub could not finish recording the push, so it sent nothing and none of the run was carried out.',
            now(),
          );
        } catch {
          // On a full disk this can fail too. The run then stays pending, and the next apply, or the
          // next Hub to serve, withdraws it before it pushes. The first failure is the one to report.
        }
        throw error;
      }
      if (!admitted) {
        return { kind: 'not-admitted' };
      }
      const outcome = unreached ?? (await pushToAgent({ ...target, pairing }, push));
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
          // The reason is recorded, so it never carries the push's sudo password, whatever the
          // connection said.
          const reason = withoutSecret(outcome.reason, push.sudoPassword).replace(/\.$/u, '');
          runs.recordRefused(
            push.run,
            reason,
            `The push never reached the Agent, so none of the run was carried out: ${reason}.`,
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
