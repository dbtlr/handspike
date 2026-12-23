import type { Database } from 'bun:sqlite';

import type { NodeIdentity, RunIdentity } from '@handspike/api/identity.js';
import { networkAnswer, networkFailure, recoveryAdvice } from '@handspike/api/network.js';
import type { NetworkCall } from '@handspike/api/network.js';
import type { HubConnections } from '@handspike/service/hub-connections.js';
import { z } from 'zod';

import type { NodePlan } from '../apply/plan.js';
import { takePushLock } from '../apply/push-lock.js';
import {
  advanceBarrier,
  clearBarrier,
  lacksManagedAccount,
  networkChecksFor,
  networkHold,
} from '../database/network-hold.js';
import type { NetworkHold } from '../database/network-hold.js';
import { runStore } from '../database/runs.js';
import { updateStore } from '../database/updates.js';

export const verifyAnswer = z.object({ detail: z.string(), outcome: z.enum(['verified', 'held']) });
type VerifyAnswer = z.output<typeof verifyAnswer>;
export type CheckSsh = (
  node: NodeIdentity,
  keyFile: string | undefined,
  signal: AbortSignal,
) => Promise<void>;
type Settings = {
  database: Database;
  links: Pick<HubConnections, 'reconnect' | 'call' | 'connectionFor'>;
  now: () => string;
  pushLocks: string;
  checkSsh: CheckSsh;
  signal?: AbortSignal;
};

export type Recovery = ReturnType<typeof networkRecovery>;

/** Only the serving Hub can establish a new Agent connection or authorize a release. */
export function networkRecovery({ database, links, now, pushLocks, checkSsh, signal }: Settings) {
  const identities = new Map<RunIdentity, string>();
  const runs = runStore(database);
  const updates = updateStore(database);
  const updating = (node: NodeIdentity) => updates.get(node)?.attempt !== undefined;

  async function call(
    node: NodeIdentity,
    connection: string,
    request: NetworkCall,
    timeoutMs = 5000,
  ) {
    const answer = await links.call(node, 'network', request, {
      closeOnNoAnswer: true,
      connection,
      timeoutMs,
    });
    if (
      answer.kind !== 'answer' ||
      answer.status !== 200 ||
      links.connectionFor(node) !== connection
    ) {
      return false;
    }
    const body = networkAnswer.safeParse(answer.body).data;
    return (
      body?.node === node &&
      body.run === request.run &&
      body.operation === request.operation &&
      body.action === request.action
    );
  }

  // Manual verification also waits for capture and report. No second attempt is made
  // in the original run, even after reconnect or replay of the checking entry.
  async function check(hold: NetworkHold, identity: string | undefined, proof?: string) {
    const { node, run, operation, checks } = hold;
    const connection = await links.reconnect(node, 20000, signal);
    const asked: NetworkCall = proof
      ? { action: 'recover', operation, proof, run }
      : { action: 'check', operation, run };
    if (!connection || !(await call(node, connection, asked, proof ? 120000 : 5000))) {
      return { connection, failure: 'agent' as const };
    }
    if (signal?.aborted) {
      return { connection, failure: 'agent' as const };
    }
    if (checks !== networkChecksFor(database, node)) {
      return { connection, failure: 'ssh' as const };
    }
    if (checks !== 'agent') {
      const limit = AbortSignal.timeout(25000);
      const stop = signal ? AbortSignal.any([limit, signal]) : limit;
      try {
        await checkSsh(node, identity, stop);
        stop.throwIfAborted();
      } catch {
        return { connection, failure: 'ssh' as const };
      }
    }
    if (signal?.aborted || links.connectionFor(node) !== connection) {
      return { connection, failure: 'agent' as const };
    }
    return { connection };
  }

  async function afterReport(node: NodeIdentity) {
    if (signal?.aborted) {
      return;
    }
    for (const run of identities.keys()) {
      const record = runs.get(run);
      if (
        !record ||
        record.endedAt ||
        record.outcome === 'withdrawn' ||
        record.outcome === 'refused'
      ) {
        identities.delete(run);
      }
    }
    const current = networkHold(database, node);
    if (current?.phase !== 'checking') {
      return;
    }
    if (!advanceBarrier(database, current, 'verifying', current.detail, now())) {
      return;
    }
    const hold = networkHold(database, node)!;
    const { run, operation } = hold;
    const { failure, connection } = await check(hold, identities.get(run));
    if (signal?.aborted) {
      return;
    }
    if (failure) {
      if (advanceBarrier(database, hold, 'failed', networkFailure[failure], now()) && connection) {
        await call(node, connection, {
          action: failure === 'agent' ? 'fail-agent' : 'fail-ssh',
          operation,
          run,
        });
      }
      return;
    }
    // Commit the proof before permission can arrive. Only the Agent's later completed
    // entry clears the Hub hold, including when the answer to this call is lost.
    if (
      advanceBarrier(
        database,
        hold,
        'passed',
        'Checks passed. Waiting for the Agent to complete the operation.',
        now(),
      )
    ) {
      await call(node, connection, { action: 'continue', operation, run });
    }
  }

  async function verify(node: NodeIdentity, identity?: string): Promise<VerifyAnswer> {
    const busy = {
      detail: `Wait for the run or update to finish and the Agent to report. If versions differ, run handspike-hub node update ${node}, then verify again.`,
      outcome: 'held',
    } as const;
    const lock = takePushLock(pushLocks, node);
    if (!lock) {
      return busy;
    }
    try {
      const hold = networkHold(database, node);
      if (!hold) {
        return {
          detail: `The Hub knows of no network hold on ${node}. An Agent at the Hub's version names its hold in every report. If this one still refuses work, check in handspike-hub node list that it reports and needs no update, then verify again.`,
          outcome: 'held',
        };
      }
      // Before the wait for a run: an adoption the Hub stopped ends only when it is started again.
      if (lacksManagedAccount(database, hold)) {
        return {
          detail: `The managed account of ${node} is missing, because its adoption did not finish, so the Hub cannot check the SSH login. Run handspike-hub node adopt, which records the account and leaves the hold, then verify again.`,
          outcome: 'held',
        };
      }
      if (runs.inProgress(node) || updating(node)) {
        return busy;
      }
      if (hold.checks === 'access' && !identity) {
        return {
          detail: 'Supply the administrator SSH identity with --identity-file FILE.',
          outcome: 'held',
        };
      }
      const proof = crypto.randomUUID();
      advanceBarrier(
        database,
        hold,
        'verifying',
        'Checking the repaired network and capturing current state.',
        now(),
      );
      const active = networkHold(database, node)!;
      const { failure, connection } = await check(active, identity, proof);
      if (failure) {
        advanceBarrier(database, active, 'failed', networkFailure[failure], now());
        return { detail: `${networkFailure[failure]} ${recoveryAdvice(node)}`, outcome: 'held' };
      }
      const detail = `Checks passed. ${node} stays on hold. Review handspike-hub node plan ${node} --fleet CHECKOUT and approve with handspike-hub node apply ${node} --digest DIGEST. The Node’s CLI with its apply grant can also review handspike plan and run handspike apply --digest DIGEST.`;
      if (!advanceBarrier(database, active, 'verified', detail, now(), { connection, id: proof })) {
        return busy;
      }
      return { detail, outcome: 'verified' };
    } finally {
      lock.release();
    }
  }

  async function release(plan: NodePlan) {
    const { node, basis, recovery } = plan;
    const hold = networkHold(database, node);
    if (
      updating(node) ||
      !hold?.proof ||
      !hold.connection ||
      !recovery?.proof ||
      hold.proof !== recovery.proof ||
      hold.checks !== networkChecksFor(database, node) ||
      links.connectionFor(node) !== hold.connection
    ) {
      return false;
    }
    const { run, operation, proof, connection } = hold;
    if (!(await call(node, connection, { action: 'release', operation, proof, run, ...basis }))) {
      return false;
    }
    return clearBarrier(database, hold, now());
  }

  return {
    afterReport,
    forget: (run: RunIdentity) => identities.delete(run),
    release,
    remember: (run: RunIdentity, keyFile: string) => identities.set(run, keyFile),
    verify,
  };
}
