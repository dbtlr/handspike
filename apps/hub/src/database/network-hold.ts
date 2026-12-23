import type { Database } from 'bun:sqlite';

import type { NodeIdentity } from '@handspike/api/identity.js';
import { networkFailure, recoveryAdvice } from '@handspike/api/network.js';
import type { NetworkBarrier } from '@handspike/api/network.js';
import type { NetworkHoldView } from '@handspike/api/requests.js';
import type { NetworkChecks, OperationPayload, RunPayload } from '@handspike/api/run.js';

import { accessRoute } from './access-routes.js';
import { clearedNetworkHold, recordNetworkHold } from './activity.js';
import { behindStore } from './behind.js';
import { runStore } from './runs.js';
import type { RunRecord } from './runs.js';
import { sshRoutes } from './ssh-routes.js';

type Phase = 'changing' | 'checking' | 'verifying' | 'passed' | 'failed' | 'verified';
export type NetworkHold = NetworkBarrier & {
  node: NodeIdentity;
  checks: NetworkChecks;
  phase: Phase;
  detail: string;
  proof: string | null;
  connection: string | null;
};

export function networkHold(database: Database, node: NodeIdentity) {
  return database.query<NetworkHold, [string]>('SELECT * FROM network_hold WHERE node=?').get(node);
}

export function networkDetail({ checks, detail, node, phase }: NetworkHold) {
  if (phase === 'verified') {
    return detail;
  }
  // A change still under way is no reason to act. A lost route or a Hub that stopped can leave it so.
  const when = phase === 'failed' ? '' : 'If this does not finish by itself: ';
  return `${detail} ${when}${recoveryAdvice(node)}${checks === 'access' ? ' Supply --identity-file FILE on the Hub.' : ''}`;
}

/**
 * Drops the hold on `node` when its pairing ends, and says whether it had one. The Agent of the same
 * machine still holds, and its next report has the Hub take that hold up again. It is no `cleared` hold.
 */
export const dropHold = (database: Database, node: NodeIdentity): boolean =>
  database.query('DELETE FROM network_hold WHERE node = ?').run(node).changes > 0;

/** What the state answer and `node list` show of the hold on `node`, when it has one. */
export function networkHoldView(
  database: Database,
  node: NodeIdentity,
): NetworkHoldView | undefined {
  const hold = networkHold(database, node);
  return hold
    ? { detail: networkDetail(hold), operation: hold.operation, run: hold.run }
    : undefined;
}

/** The logins that must work after a network change on `node`, by the routes the Hub holds. */
export function networkChecksFor(database: Database, node: NodeIdentity): NetworkChecks {
  if (accessRoute(database, node)) {
    return 'access';
  }
  return sshRoutes(database).get(node) ? 'adoption' : 'agent';
}

// Whether the Hub sent `run` to change a Node's own configuration.
const isApplyRun = (database: Database, run: string): boolean =>
  database.query('SELECT 1 FROM run WHERE identity = ? AND procedure_run IS NULL').get(run) !==
  null;

// A Node is behind on its own configuration. A procedure's step is no part of it, and a run this Hub
// never sent leaves nothing owed, so neither says anything about the Node being behind. An apply
// marks its Node before it sends a network change, so a Node with no mark had it ended by a confirmed
// restore, and only a change that failed marks it again.
function mark(database: Database, hold: NetworkHold, event: 'held' | 'hold-changed', at: string) {
  const { node, run, detail, phase } = hold;
  recordNetworkHold(database, hold, event, detail, at);
  const behind = behindStore(database);
  if (isApplyRun(database, run) && (phase === 'failed' || behind.get(node) !== undefined)) {
    behind.mark(node, 'held', networkDetail(hold), run, at);
  }
}

// A late callback must never change a later barrier or replace a failure with success.
export function advanceBarrier(
  database: Database,
  from: NetworkHold,
  phase: Phase,
  detail: string,
  at: string,
  proof?: { id: string; connection: string },
) {
  return database
    .transaction(() => {
      const { node, operation, run } = from;
      const changed = database
        .query(`UPDATE network_hold SET phase=?,detail=?,proof=?,connection=?
      WHERE node=? AND run=? AND operation=? AND phase=? AND proof IS ?`)
        .run(
          phase,
          detail,
          proof?.id ?? null,
          proof?.connection ?? null,
          node,
          run,
          operation,
          from.phase,
          from.proof,
        );
      if (!changed.changes) {
        return false;
      }
      if (from.detail !== detail) {
        mark(database, networkHold(database, node)!, 'hold-changed', at);
      }
      return true;
    })
    .immediate();
}

export function clearBarrier(database: Database, hold: NetworkHold, at: string) {
  return database
    .transaction(() => {
      const { node, operation, run, phase, proof } = hold;
      if (phase !== 'passed' && phase !== 'verified') {
        return false;
      }
      const deleted = database
        .query(
          'DELETE FROM network_hold WHERE node=? AND run=? AND operation=? AND phase=? AND proof IS ?',
        )
        .run(node, run, operation, phase, proof);
      if (!deleted.changes) {
        return false;
      }
      recordNetworkHold(
        database,
        hold,
        'cleared',
        phase === 'passed'
          ? 'Network checks passed.'
          : 'Network checks passed and a fresh plan was approved.',
        at,
      );
      const behind = behindStore(database);
      if (phase === 'passed' && isApplyRun(database, run) && behind.get(node) !== undefined) {
        behind.mark(node, 'applying', 'Network checks passed.', run, at);
      }
      return true;
    })
    .immediate();
}

/** Fold only a new entry of the accepted run, in the same transaction as the acknowledgement. */
export function recordBarrier(
  database: Database,
  node: NodeIdentity,
  entry: Extract<RunPayload, { event: 'network' }>,
  at: string,
) {
  const { run, operation, phase } = entry;
  const hold = networkHold(database, node);
  if (phase === 'changing' && !hold) {
    const result = database
      .query(`INSERT INTO network_hold (node,run,operation,checks,phase,detail)
      SELECT ?,run,operation,network,'changing',? FROM run_operation
      WHERE run=? AND operation=? AND status='working' AND network IS NOT NULL`)
      .run(
        node,
        'Network change in progress. If the Agent cannot return, check the route to the Hub.',
        run,
        operation,
      );
    if (result.changes) {
      mark(database, networkHold(database, node)!, 'held', at);
    }
  } else if (
    phase === 'checking' &&
    hold?.run === run &&
    hold.operation === operation &&
    hold.phase === 'changing'
  ) {
    advanceBarrier(
      database,
      hold,
      'checking',
      'Waiting for a fresh Agent connection and a successful Hub call.',
      at,
    );
  }
}

// A report can be on its way while the Agent releases the hold it names. The Agent gives a report up
// after 30 seconds, and the rest is for a slow Hub.
const reportInTransitMs = 60_000;

/**
 * Takes up the hold that a report of `node` names when the Hub holds none for that change, or one for
 * another. An Agent keeps a single hold and answers to no other, so its own is the one to recover.
 */
export function takeUpHold(
  database: Database,
  node: NodeIdentity,
  { operation, run }: NetworkBarrier,
  at: string,
) {
  const before = networkHold(database, node);
  if (before?.run === run && before.operation === operation) {
    return;
  }
  const runs = runStore(database);
  // The entries of a run that the Agent took, or may be taking now, bring its hold themselves, in
  // their order. A push that got no answer hides no other run's hold: an Agent at another version
  // refuses to withdraw it, so it can stay open for long.
  const open = runs.inProgress(node);
  if (
    open?.carriedBy === 'agent' &&
    (open.run === run || runs.get(open.run)?.outcome !== 'unanswered')
  ) {
    return;
  }
  // A release from after `at` was recorded before the Hub's clock was set back, so it says nothing of
  // this report.
  const since = new Date(Date.parse(at) - reportInTransitMs).toISOString();
  if (clearedNetworkHold(database, { node, operation, run }, since, at)) {
    return;
  }
  database
    .query(`INSERT OR REPLACE INTO network_hold (node,run,operation,checks,phase,detail)
      VALUES (?,?,?,?,'failed',?)`)
    .run(
      node,
      run,
      operation,
      networkChecksFor(database, node),
      runs.get(run) ? networkFailure.change : networkFailure.unrecorded,
    );
  mark(database, networkHold(database, node)!, before ? 'hold-changed' : 'held', at);
}

export function settleBarrier(
  database: Database,
  node: NodeIdentity,
  result: OperationPayload,
  at: string,
) {
  const hold = networkHold(database, node);
  if (
    !hold ||
    hold.run !== result.run ||
    hold.operation !== result.operation ||
    hold.phase === 'failed' ||
    hold.phase === 'verified'
  ) {
    return;
  }
  if (result.status === 'completed' && hold.phase === 'passed') {
    clearBarrier(database, hold, at);
  } else {
    advanceBarrier(
      database,
      hold,
      'failed',
      hold.phase === 'changing' ? networkFailure.change : networkFailure.agent,
      at,
    );
  }
}

/**
 * Whether `operation` of `run` got as far as its connection checks, which follow a change that did
 * what it was to do. The hold itself no longer tells once the operator repaired the network.
 */
export function reachedNetworkCheck(
  database: Database,
  { log, node, run }: Pick<RunRecord, 'log' | 'node' | 'run'>,
  operation: string,
): boolean {
  return (
    database
      .query(
        `SELECT 1 FROM state_shift WHERE node = ? AND log = ? AND kind = 'run'
           AND json_extract(payload, '$.event') = 'network'
           AND json_extract(payload, '$.phase') = 'checking'
           AND json_extract(payload, '$.run') = ? AND json_extract(payload, '$.operation') = ?
         LIMIT 1`,
      )
      .get(node, log, run, operation) !== null
  );
}

export function plannedRecovery(database: Database, node: NodeIdentity) {
  const hold = networkHold(database, node);
  if (!hold) {
    return undefined;
  }
  const { run, operation, checks, proof } = hold;
  return { checks, detail: networkDetail(hold), operation, run, ...(proof && { proof }) };
}

/** Record loss of the verified connection together with its close, including at Hub restart. */
export function invalidateProof(database: Database, at: string, connection?: string) {
  const verified = database
    .query<NetworkHold, [string | null]>(
      "SELECT * FROM network_hold WHERE phase='verified' AND (?1 IS NULL OR connection=?1)",
    )
    .all(connection ?? null);
  for (const hold of verified) {
    advanceBarrier(
      database,
      hold,
      'failed',
      'The verified Agent connection closed. Repeat the checks.',
      at,
    );
  }
}

/** An update or SSH run must not start while an accepted network change can still arm a hold. */
export function networkBlock(database: Database, node: NodeIdentity) {
  const hold = networkHold(database, node);
  return hold ? networkDetail(hold) : pendingNetworkRun(database, node);
}

/**
 * Whether `hold` waits for a login the Hub cannot try, because the adoption that records the managed
 * account did not complete.
 */
export function lacksManagedAccount(database: Database, { checks, node }: NetworkHold): boolean {
  return checks === 'adoption' && sshRoutes(database).get(node)?.managedAccount === undefined;
}

/** `networkBlock` for an adoption, which alone can record the account that such a hold waits for. */
export function adoptionBlock(database: Database, node: NodeIdentity) {
  const hold = networkHold(database, node);
  return hold && lacksManagedAccount(database, hold)
    ? pendingNetworkRun(database, node)
    : networkBlock(database, node);
}

function pendingNetworkRun(database: Database, node: NodeIdentity) {
  const pending = database
    .query(`SELECT 1 FROM run JOIN run_operation ON run.identity=run_operation.run
    WHERE run.node=? AND run.ended_at IS NULL AND run.outcome IN ('pending','unanswered','accepted')
    AND run_operation.network IS NOT NULL LIMIT 1`)
    .get(node);
  return pending ? 'Wait for the network run to finish and check node activity.' : undefined;
}
