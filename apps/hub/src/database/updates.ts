import type { Database } from 'bun:sqlite';

import { attemptIdentitySchema, nodeIdentitySchema } from '@handspike/api/identity.js';
import type { AttemptIdentity, InstanceIdentity, NodeIdentity } from '@handspike/api/identity.js';
import { assertInstant } from '@handspike/service/migrations.js';

// The Hub's record of bringing each Node to its version (migration 11): where
// each Node stands in the three steps, each attempt at step 1 or step 2, and each Node's build
// target. Only the update runner (`../update/runner.ts`) writes the steps, under the Node's update
// lock; adoption, the reinstall, and the report recorder write the target.

/** The step a Node stands at, or how its steps ended. */
export type UpdateState = 'step-1' | 'step-2' | 'operator' | 'offline' | 'current';

/** A step the Hub carries out itself: the update call, or the reinstall over SSH. */
export type UpdateStep = 1 | 2;

/** What started the steps: a report that showed a program behind, the schedule, or an operator. */
export type UpdateCause = 'report' | 'schedule' | 'operator';

/** How an attempt ended. */
export type AttemptOutcome = 'succeeded' | 'failed' | 'unreached' | 'stopped';

/** An update an Agent accepted, to restart into the new build. */
export type AcceptedUpdate = { readonly version: string; readonly at: string };

/** Where a Node stands in being brought to a version. */
export type NodeUpdate = {
  readonly node: NodeIdentity;
  /** The Hub's version the steps bring the Node to. */
  readonly version: string;
  readonly state: UpdateState;
  /** The attempt under way, in `step-1` and `step-2`. */
  readonly attempt: AttemptIdentity | undefined;
  /** How the last attempt at step 1 failed since the Hub started over, in one sentence. */
  readonly step1Failure: string | undefined;
  /** How the last attempt at step 2 failed since the Hub started over, in one sentence. */
  readonly step2Failure: string | undefined;
  /**
   * The last update the Node's Agent accepted, while the Hub has heard no report since from another
   * instance than the one that accepted it: the Agent has not come back from its restart. It can be
   * of an earlier version than `version`. An Agent paired since accepted nothing.
   */
  readonly notBack: AcceptedUpdate | undefined;
  /** When the Hub last started over at step 1. */
  readonly since: string;
  readonly recordedAt: string;
};

/** One attempt at step 1 or step 2. */
export type UpdateAttempt = {
  readonly attempt: AttemptIdentity;
  readonly node: NodeIdentity;
  readonly version: string;
  readonly step: UpdateStep;
  readonly cause: UpdateCause;
  readonly startedAt: string;
  /** When the Hub heard that the Agent accepted the attempt and would restart into the new build. */
  readonly acceptedAt: string | undefined;
  readonly ended:
    | { readonly at: string; readonly outcome: AttemptOutcome; readonly detail: string }
    | undefined;
};

/** Where the Hub learned a Node's build target. */
export type TargetSource = 'ssh' | 'report';

export type NodeTarget = {
  readonly target: string;
  readonly source: TargetSource;
  readonly recordedAt: string;
};

export type UpdateStore = {
  get: (node: NodeIdentity) => NodeUpdate | undefined;
  /** Every Node with a record. */
  nodes: () => readonly NodeIdentity[];
  /**
   * Records an attempt at `step` as under way for `node`, in one transaction. Step 1 starts over:
   * it clears both failures and sets `since`. Step 2 keeps step 1's failure.
   */
  startStep: (
    node: NodeIdentity,
    version: string,
    step: UpdateStep,
    attempt: AttemptIdentity,
    cause: UpdateCause,
    at: string,
  ) => void;
  /**
   * Ends the attempt under way for `node` with `outcome`, and moves the Node to `state`, in one
   * transaction. A failure or an unreached attempt is kept as the step's failure.
   */
  endStep: (
    node: NodeIdentity,
    outcome: AttemptOutcome,
    detail: string,
    state: Exclude<UpdateState, 'step-1' | 'step-2'> | undefined,
    at: string,
  ) => void;
  /** Records that `instance` accepted the update call of `attempt` and restarts into the new build. */
  recordAccepted: (attempt: AttemptIdentity, instance: InstanceIdentity, at: string) => void;
  /**
   * Forgets where `node` stands and the build target its Agent named when its pairing ends, so that a
   * failure of the earlier Agent holds no step back from the next one, and its platform chooses no build
   * for it. The attempts stay, and so does a step under way, which its runner ends.
   */
  forget: (node: NodeIdentity) => void;
  /** Records `node` as at `version` with no step, as when its Agent came back after its steps ended. */
  settle: (node: NodeIdentity, version: string, at: string) => void;
  attempt: (attempt: AttemptIdentity) => UpdateAttempt | undefined;
  /** The attempts at `node`'s steps, oldest first. */
  attempts: (node: NodeIdentity) => readonly UpdateAttempt[];
  target: (node: NodeIdentity) => NodeTarget | undefined;
  recordTarget: (node: NodeIdentity, target: string, source: TargetSource, at: string) => void;
};

type NodeUpdateRow = {
  node: string;
  version: string;
  state: UpdateState;
  attempt: string | null;
  step_1_failure: string | null;
  step_2_failure: string | null;
  since: string;
  recorded_at: string;
};

type AttemptRow = {
  attempt: string;
  node: string;
  version: string;
  step: UpdateStep;
  cause: UpdateCause;
  started_at: string;
  accepted_at: string | null;
  ended_at: string | null;
  outcome: AttemptOutcome | null;
  detail: string | null;
};

const attemptOf = (row: AttemptRow): UpdateAttempt => ({
  acceptedAt: row.accepted_at ?? undefined,
  attempt: attemptIdentitySchema.parse(row.attempt),
  cause: row.cause,
  ended:
    row.ended_at === null || row.outcome === null || row.detail === null
      ? undefined
      : { at: row.ended_at, detail: row.detail, outcome: row.outcome },
  node: nodeIdentitySchema.parse(row.node),
  startedAt: row.started_at,
  step: row.step,
  version: row.version,
});

export function updateStore(database: Database): UpdateStore {
  const find = database.query<NodeUpdateRow, [string]>('SELECT * FROM node_update WHERE node = ?');
  const every = database.query<{ node: string }, []>('SELECT node FROM node_update ORDER BY node');
  const insertAttempt = database.query(
    `INSERT INTO update_attempt (attempt, node, version, step, cause, started_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const endAttempt = database.query(
    `UPDATE update_attempt SET ended_at = ?, outcome = ?, detail = ?
     WHERE attempt = ? AND ended_at IS NULL`,
  );
  const startOver = database.query(
    `INSERT INTO node_update (node, version, state, attempt, step_1_failure, step_2_failure, since, recorded_at)
     VALUES (?1, ?2, 'step-1', ?3, NULL, NULL, ?4, ?4)
     ON CONFLICT (node) DO UPDATE SET
       version = excluded.version, state = 'step-1', attempt = excluded.attempt,
       step_1_failure = NULL, step_2_failure = NULL, since = excluded.since,
       recorded_at = excluded.recorded_at`,
  );
  const toStep2 = database.query(
    `UPDATE node_update SET state = 'step-2', attempt = ?, recorded_at = ? WHERE node = ? AND version = ?`,
  );
  const accept = database.query(
    'UPDATE update_attempt SET accepted_at = ?, accepted_by = ? WHERE attempt = ?',
  );
  const lastNotBack = database.query<AcceptedUpdate, [string]>(
    `SELECT version, accepted_at AS at FROM (
       SELECT * FROM update_attempt WHERE node = ? AND accepted_at IS NOT NULL
       ORDER BY accepted_at DESC, rowid DESC LIMIT 1
     ) AS last
     WHERE NOT EXISTS (SELECT 1 FROM node_report AS report WHERE report.node = last.node
       AND report.heard_at > last.accepted_at AND report.instance <> last.accepted_by)
       AND NOT EXISTS (SELECT 1 FROM node WHERE identity = last.node
         AND paired_at > last.accepted_at)`,
  );
  const toCurrent = database.query(
    `UPDATE node_update SET state = 'current', version = ?, recorded_at = ?
     WHERE node = ? AND attempt IS NULL`,
  );
  const forget = database.query('DELETE FROM node_update WHERE node = ? AND attempt IS NULL');
  // An adoption reads the target over SSH before it pairs the machine, so that one is of the next.
  const forgetTarget = database.query(
    "DELETE FROM node_target WHERE node = ? AND source = 'report'",
  );
  const settle = database.query(
    `UPDATE node_update SET state = ?, attempt = NULL, recorded_at = ?,
       step_1_failure = CASE WHEN ? THEN ? ELSE step_1_failure END,
       step_2_failure = CASE WHEN ? THEN ? ELSE step_2_failure END
     WHERE node = ?`,
  );
  const findAttempt = database.query<AttemptRow, [string]>(
    'SELECT * FROM update_attempt WHERE attempt = ?',
  );
  const nodeAttempts = database.query<AttemptRow, [string]>(
    'SELECT * FROM update_attempt WHERE node = ? ORDER BY started_at, rowid',
  );
  const findTarget = database.query<
    { target: string; source: TargetSource; recorded_at: string },
    [string]
  >('SELECT target, source, recorded_at FROM node_target WHERE node = ?');
  const writeTarget = database.query(
    `INSERT INTO node_target (node, target, source, recorded_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (node) DO UPDATE SET
       target = excluded.target, source = excluded.source, recorded_at = excluded.recorded_at`,
  );

  const get = (node: NodeIdentity): NodeUpdate | undefined => {
    const row = find.get(node);
    return row === null
      ? undefined
      : {
          attempt: row.attempt === null ? undefined : attemptIdentitySchema.parse(row.attempt),
          node,
          notBack: lastNotBack.get(node) ?? undefined,
          recordedAt: row.recorded_at,
          since: row.since,
          state: row.state,
          step1Failure: row.step_1_failure ?? undefined,
          step2Failure: row.step_2_failure ?? undefined,
          version: row.version,
        };
  };

  const start = database.transaction(
    (
      node: NodeIdentity,
      version: string,
      step: UpdateStep,
      attempt: AttemptIdentity,
      cause: UpdateCause,
      at: string,
    ) => {
      insertAttempt.run(attempt, node, version, step, cause, at);
      if (step === 1) {
        startOver.run(node, version, attempt, at);
        return;
      }
      const held = get(node);
      if (held === undefined || held.version !== version) {
        throw new Error(
          `Step 2 for ${node} at ${version} starts only after step 1 at that version.`,
        );
      }
      toStep2.run(attempt, at, node, version);
    },
  );

  const end = database.transaction(
    (
      node: NodeIdentity,
      outcome: AttemptOutcome,
      detail: string,
      state: Exclude<UpdateState, 'step-1' | 'step-2'> | undefined,
      at: string,
    ) => {
      const held = get(node);
      if (held?.attempt === undefined) {
        throw new Error(`No step is under way for ${node}.`);
      }
      endAttempt.run(at, outcome, detail, held.attempt);
      const failed = outcome === 'failed' || outcome === 'unreached';
      const step = held.state === 'step-1' ? 1 : 2;
      settle.run(
        state ?? held.state,
        at,
        failed && step === 1 ? 1 : 0,
        detail,
        failed && step === 2 ? 1 : 0,
        detail,
        node,
      );
    },
  );

  return {
    attempt: (attempt) => {
      const row = findAttempt.get(attempt);
      return row === null ? undefined : attemptOf(row);
    },
    attempts: (node) => nodeAttempts.all(node).map(attemptOf),
    endStep: (node, outcome, detail, state, at) => {
      assertInstant('at', at);
      end.immediate(node, outcome, detail, state, at);
    },
    forget: (node) => {
      forget.run(node);
      forgetTarget.run(node);
    },
    get,
    nodes: () => every.all().map((row) => nodeIdentitySchema.parse(row.node)),
    recordAccepted: (attempt, instance, at) => {
      assertInstant('at', at);
      accept.run(at, instance, attempt);
    },
    recordTarget: (node, target, source, at) => {
      assertInstant('at', at);
      writeTarget.run(node, target, source, at);
    },
    settle: (node, version, at) => {
      assertInstant('at', at);
      toCurrent.run(version, at, node);
    },
    startStep: (node, version, step, attempt, cause, at) => {
      assertInstant('at', at);
      start.immediate(node, version, step, attempt, cause, at);
    },
    target: (node) => {
      const row = findTarget.get(node);
      return row === null
        ? undefined
        : { recordedAt: row.recorded_at, source: row.source, target: row.target };
    },
  };
}
