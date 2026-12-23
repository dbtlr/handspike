import type { Database } from 'bun:sqlite';

import type { NodeIdentity } from '@handspike/api/identity.js';
import { networkFailure, recoveryAdvice } from '@handspike/api/network.js';
import type { NetworkBarrier } from '@handspike/api/network.js';
import type { NetworkChecks, OperationPayload, RunPayload } from '@handspike/api/run.js';

import { recordNetworkHold } from './activity.js';
import { behindStore } from './behind.js';
import { isProcedureRun } from './procedures.js';
import type { RunRecord } from './runs.js';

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

export function networkDetail(hold: NetworkHold) {
  if (hold.phase === 'verified') {
    return hold.detail;
  }
  return `${hold.detail} ${recoveryAdvice(hold.node)}${hold.checks === 'access' ? ' Supply --identity-file FILE on the Hub.' : ''}`;
}

// A Node is behind on its own configuration. A procedure's step is no part of it, so neither its
// hold nor its success says anything about the Node being behind. An apply marks its Node before it
// sends a network change, so a Node with no mark had it ended by a confirmed restore, and only a
// change that failed marks it again.
function mark(database: Database, hold: NetworkHold, event: 'held' | 'hold-changed', at: string) {
  const { node, run, detail, phase } = hold;
  recordNetworkHold(database, node, run, event, detail, at);
  const behind = behindStore(database);
  if (!isProcedureRun(database, run) && (phase === 'failed' || behind.get(node) !== undefined)) {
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
        node,
        run,
        'cleared',
        phase === 'passed'
          ? 'Network checks passed.'
          : 'Network checks passed and a fresh plan was approved.',
        at,
      );
      const behind = behindStore(database);
      if (phase === 'passed' && !isProcedureRun(database, run) && behind.get(node) !== undefined) {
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
  if (hold) {
    return networkDetail(hold);
  }
  const pending = database
    .query(`SELECT 1 FROM run JOIN run_operation ON run.identity=run_operation.run
    WHERE run.node=? AND run.ended_at IS NULL AND run.outcome IN ('pending','unanswered','accepted')
    AND run_operation.network IS NOT NULL LIMIT 1`)
    .get(node);
  return pending ? 'Wait for the network run to finish and check node activity.' : undefined;
}
