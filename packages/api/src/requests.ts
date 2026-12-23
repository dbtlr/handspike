import { packageState } from '@handspike/engine/packages/schema.js';
import { z } from 'zod';

import { driftReasonSchema, nodeDriftSchema } from './drift.js';
import { logIdentitySchema, nodeIdentitySchema, runIdentitySchema } from './identity.js';
import { entryPositionSchema, networkChecks } from './run.js';
import { sudoPasswordSchema } from './sudo.js';

// The CLI's requests to the Hub: plan, apply, the run read, and state, each for the Node
// whose CLI credential the request carries. A request body refuses a field it does not know.
// An answer grows only by adding fields and a reader ignores a field it does not know,
// so every answer schema strips unknown keys. No answer carries an operation's inputs, which can
// hold secret values.

/**
 * A value as a writer may hold it: the schema's output with every object and array read-only, so
 * the Hub's own read-only records satisfy it. Strings, branded ones included, stay as they are.
 */
export type Wire<T> = T extends string | number | boolean | null | undefined
  ? T
  : T extends readonly (infer Item)[]
    ? readonly Wire<Item>[]
    : { readonly [Key in keyof T]: Wire<T[Key]> };

/** A schema's value as a writer may hold it, and as a reader may read it. */
export type WireOf<Schema extends z.ZodType> = Wire<z.output<Schema>>;

/**
 * A plan's digest: the SHA-256, in lowercase hexadecimal, of the canonical JSON of what
 * the push would carry and what it would leave out.
 */
export const planDigestSchema = z.string().regex(/^[0-9a-f]{64}$/u);

/** A plan states only the operator's intent. */
export const planRequestSchema = z.strictObject({
  approveJobs: z.boolean().optional(),
  sudo: z.boolean().optional(),
});

export type PlanRequest = WireOf<typeof planRequestSchema>;

/** Either authorization requires the digest of the plan the operator reviewed. */
export const applyRequestSchema = z
  .strictObject({
    approveJobs: z.boolean().optional(),
    approveNetwork: z.literal(true).optional(),
    digest: planDigestSchema.optional(),
    sudoPassword: sudoPasswordSchema.optional(),
  })
  .refine(
    (request) =>
      request.digest !== undefined ||
      (!request.approveNetwork && !request.approveJobs && request.sudoPassword === undefined),
  );

export type ApplyRequest = z.infer<typeof applyRequestSchema>;

/** The most bytes of a plan or apply request's body the Hub reads; it refuses a larger one 413. */
export const maxRequestBytes = 16 * 1024;

/** The answer to a request the caller's Node holds no grant for. HTTP 403. */
export const notGrantedSchema = z.object({ code: z.literal('not_granted'), grant: z.string() });

/** The Hub has no Fleet configuration checkout it can read, so it makes no plan. HTTP 503. */
export const noFleetConfigurationSchema = z.object({ code: z.literal('no_fleet_configuration') });

/** The Hub is stopping, so it took on nothing: try again once it serves again. HTTP 503. */
export const stoppingSchema = z.object({ code: z.literal('stopping') });

export type Stopping = z.infer<typeof stoppingSchema>;

/** A run of another Node, or one the Hub does not hold, or a path the caller cannot reach. HTTP 404. */
export const notFoundSchema = z.object({ code: z.literal('not_found') });

/** A request body the Hub cannot take. HTTP 400. */
export const malformedRequestSchema = z.object({
  code: z.literal('malformed'),
  detail: z.string(),
});

const names = z.array(z.string());

/** One change the plan finds, without the operation or the file text behind it. */
export const planRowSchema = z.object({
  action: z.string(),
  detail: z.string(),
  item: z.string(),
  provider: z.string(),
});

/**
 * The stage of a procedure that lists the declaration and has yet to release it. `unknownParts`
 * marks a withdrawal held because no release covers all the stage lists now, so the Hub cannot tell
 * whether a use it lists placed the thing.
 */
const rolloutSchema = z.object({
  procedure: z.string(),
  stage: z.string(),
  unknownParts: z.literal(true).optional(),
});

/** Why the Hub holds an operation back. */
export const holdReasonSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('attended') }),
  z.object({
    formula: z.string(),
    kind: z.literal('formula-not-held'),
    version: z.number().int(),
  }),
  // Keep a readable prerequisite for older CLIs that ignore fact, jobApproval or rollout.
  z.object({
    fact: z.string().optional(),
    jobApproval: z.literal(true).optional(),
    kind: z.literal('requires-held'),
    operation: z.string(),
    rollout: rolloutSchema.optional(),
    sudoPermission: z.enum(['denied', 'password-required', 'unknown', 'missing']).optional(),
  }),
]);

export type HoldReason = WireOf<typeof holdReasonSchema>;

/**
 * Parts what a plan holds into the operations that wait for a stage of a procedure, with those held
 * behind them, and the others. The first kind says nothing about the Node being behind.
 */
export function splitHolds<T extends { readonly id: string; readonly reason: HoldReason }>(
  held: readonly T[],
): { readonly staged: readonly T[]; readonly owed: readonly T[] } {
  const waits = new Set<string>();
  for (let before = -1; before < waits.size;) {
    before = waits.size;
    for (const { id, reason } of held) {
      if (
        reason.kind === 'requires-held' &&
        (reason.rollout !== undefined || waits.has(reason.operation))
      ) {
        waits.add(id);
      }
    }
  }
  return {
    owed: held.filter(({ id }) => !waits.has(id)),
    staged: held.filter(({ id }) => waits.has(id)),
  };
}

/** An operation of a run as an answer gives it: without its inputs. */
export const operationViewSchema = z.object({
  attended: z.boolean(),
  barrier: z.boolean(),
  formula: z.string(),
  formulaVersion: z.number().int(),
  id: z.string(),
  network: networkChecks.optional(),
  requires: names,
});

const choices = {
  checkAs: z.enum(['user', 'root']).optional(),
  elevation: z.enum(['user', 'sudo', 'root']).optional(),
  needsSudo: z.enum(['declared', 'discovered']).optional(),
};
const placingUseSchema = z.object({
  at: z.string(),
  recipe: z.string(),
  recipeScopes: names,
  scopes: names,
});
/**
 * What must succeed first: a step by name, or, by `kind`, a package by its key, such as
 * `mise:node`, a file or link by its destination, such as `~/bin/report`, or a key by its name.
 */
const requirementSchema = z.object({
  kind: z.enum(['package', 'file', 'link', 'key']).optional(),
  step: z.string(),
  through: names,
});

const otherPlacementSchema = z.object({ at: z.string(), uses: z.array(placingUseSchema) });

/** The uses and scopes that placed this operation, its declaration in recipes.yaml (`at`),
 * and the source of each prerequisite. The trace contains names and locations only. */
export const recipeTraceSchema = z.object({
  /** Other uses that place the same package, identically, each with its declaration. */
  also: z.array(otherPlacementSchema).optional(),
  at: z.string(),
  /** The scopes whose `packages.yaml` declare the same package, identically. */
  declaredIn: names.optional(),
  requires: z.array(requirementSchema),
  uses: z.array(placingUseSchema),
});

export type RecipeTrace = WireOf<typeof recipeTraceSchema>;

export const heldOperationSchema = z.object({
  description: z.string(),
  id: z.string(),
  network: networkChecks.optional(),
  ...choices,
  reason: holdReasonSchema,
  /** Set when a recipe placed the operation's step. */
  trace: recipeTraceSchema.optional(),
});

/** An operation the plan sends, with what the formula says it does. */
export const plannedOperationSchema = z.object({
  /** Set when the plan sends the operation again for a reason drift gave. */
  again: driftReasonSchema.optional(),
  description: z.string(),
  ...choices,
  operation: operationViewSchema,
  /** Set when a recipe placed the operation's step. */
  trace: recipeTraceSchema.optional(),
});

/** A plan as `node plan` shows it and the plan request answers it: no operation carries inputs. */
export const planViewSchema = z.object({
  approveJobs: z.boolean().optional(),
  /** The Node's state the plan was made from: its current log and the last sequence folded in. */
  basis: z.object({ log: logIdentitySchema, sequence: z.number().int() }),
  /** The changes that have no operation: the Hub reports them and cannot apply them. */
  cannotApply: z.array(planRowSchema),
  changes: z.array(planRowSchema),
  /** Set when the Node's full passwordless sudo released work that needs root. */
  fullPasswordlessSudo: z.literal(true).optional(),
  held: z.array(heldOperationSchema),
  identity: z.literal(true).optional(),
  next: z.string().optional(),
  node: nodeIdentitySchema,
  plannedAt: z.string(),
  recovery: z
    .object({
      checks: networkChecks,
      detail: z.string(),
      operation: z.string(),
      proof: z.uuid().optional(),
      run: runIdentitySchema,
    })
    .optional(),
  run: z.array(plannedOperationSchema),
  sudo: z.boolean().optional(),
});

export type PlanView = WireOf<typeof planViewSchema>;

/** Legacy clients cannot approve a barrier or release merely by echoing the plan digest. */
export function needsNetworkApproval(plan: Pick<PlanView, 'recovery' | 'run'>) {
  return (
    Boolean(plan.recovery) || plan.run.some(({ operation }) => operation.network !== undefined)
  );
}

/** Why the Hub makes no plan for a Node. */
export const planRefusalSchema = z.discriminatedUnion('kind', [
  z.object({ detail: z.string(), kind: z.literal('not-declared') }),
  z.object({ kind: z.literal('never-reported') }),
  z.object({ kind: z.literal('no-home') }),
  z.object({
    declared: z.enum(['darwin', 'debian']),
    kind: z.literal('platform-mismatch'),
    reported: z.string().optional(),
  }),
  z.object({ kind: z.literal('state-incomplete'), missing: names }),
  z.object({ kind: z.literal('capture-failed'), providers: names }),
  z.object({ detail: z.string(), kind: z.literal('state-unreadable') }),
  z.object({ detail: z.string(), kind: z.literal('planning-failed') }),
]);

export type PlanRefusal = WireOf<typeof planRefusalSchema>;

/** Why an apply pushed nothing, or why what it pushed did not get to run. */
export const applyRefusalSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('not-paired') }),
  z.object({
    agentVersion: z.string().optional(),
    kind: z.literal('not-at-hub-version'),
    /** Where the steps that bring the Node to the Hub's version stand, when they say anything. */
    update: z.string().optional(),
  }),
  z.object({ kind: z.literal('unanswered-run'), run: runIdentitySchema }),
  z.object({ detail: z.string(), kind: z.literal('malformed') }),
  z.object({ kind: z.literal('push-under-way') }),
  z.object({
    carriedBy: z.enum(['agent', 'hub']),
    kind: z.literal('run-in-progress'),
    run: runIdentitySchema,
  }),
  z.object({ kind: z.literal('state-moved') }),
  z.object({ kind: z.literal('agent-refused'), refusal: z.string(), run: runIdentitySchema }),
  z.object({
    kind: z.literal('no-answer'),
    outcome: z.enum(['unanswered', 'withdrawn']),
    run: runIdentitySchema,
  }),
]);

export type ApplyRefusal = WireOf<typeof applyRefusalSchema>;

/** The Hub's record that a Node is behind: planned changes not known to have completed. */
export const behindRecordSchema = z.object({
  /** One sentence for the operator. */
  detail: z.string(),
  needsSudo: z.boolean().optional(),
  node: nodeIdentitySchema,
  reason: z.enum([
    'applying',
    'unreached',
    'run-in-progress',
    'unanswered-run',
    'not-at-hub-version',
    'held',
    'incomplete',
  ]),
  /** When the latest mark was made. */
  recordedAt: z.string(),
  /** The run the reason is about, when there is one. */
  run: runIdentitySchema.optional(),
  /** When the Node first fell behind. */
  since: z.string(),
});

export type BehindRecord = WireOf<typeof behindRecordSchema>;

/** An operation's status as the Hub holds it. */
export const operationStatusSchema = z.enum([
  'pending',
  'working',
  'completed',
  'failed',
  'skipped',
]);

/** One operation of a recorded run, without its inputs. */
export const recordedOperationSchema = operationViewSchema.extend({
  /** The detail of the status the operation ended in, absent while it has not ended. */
  detail: z.string().optional(),
  /** A failure at the Agent's start of an operation that never had leave to start. */
  neverRan: z.boolean(),
  /** A failure that may have changed the Node. */
  outcomeUnknown: z.boolean(),
  reason: z.enum(['needs-sudo', 'sudo-password-refused', 'sudo-validation-failed']).optional(),
  status: operationStatusSchema,
  /** The Hub's time of the latest status. */
  statusAt: z.string(),
  /** The Agent's time of the latest status, absent for one the Hub decided itself. */
  statusOccurredAt: z.string().optional(),
});

export type RecordedOperation = WireOf<typeof recordedOperationSchema>;

/** What the Hub holds of a run's call. */
export const runOutcomeSchema = z.enum([
  'pending',
  'accepted',
  'refused',
  'unanswered',
  'withdrawn',
  'lost',
]);

/** The run read's answer: a run of the caller's Node as the Hub records it, without any inputs. */
export const runRecordSchema = z.object({
  accepted: entryPositionSchema.optional(),
  endedAt: z.string().optional(),
  log: logIdentitySchema,
  node: nodeIdentitySchema,
  /** The operations, in the push's order. */
  operations: z.array(recordedOperationSchema),
  outcome: runOutcomeSchema,
  recordedAt: z.string(),
  refusal: z.string().optional(),
  run: runIdentitySchema,
  settledAt: z.string().optional(),
});

export type RunRecord = WireOf<typeof runRecordSchema>;

/** The plan request's answer, HTTP 200: the plan with its digest, or why the Hub made none. */
export const planAnswerSchema = z.discriminatedUnion('outcome', [
  z.object({
    behind: behindRecordSchema.nullable(),
    digest: planDigestSchema,
    node: nodeIdentitySchema,
    outcome: z.literal('planned'),
    plan: planViewSchema,
  }),
  z.object({
    behind: behindRecordSchema.nullable(),
    node: nodeIdentitySchema,
    outcome: z.literal('refused'),
    refusal: planRefusalSchema,
  }),
]);

export type PlanAnswer = WireOf<typeof planAnswerSchema>;

// The fields of every apply answer for which the Hub made a plan: the plan and its digest.
const plannedApply = {
  behind: behindRecordSchema.nullable(),
  digest: planDigestSchema,
  node: nodeIdentitySchema,
  plan: planViewSchema,
};

/**
 * The apply request's answer, HTTP 200: how the apply ended. `plan-changed` pushed nothing and gives
 * the new plan; `pushed` names the run.
 */
export const applyAnswerSchema = z.discriminatedUnion('outcome', [
  z.object({
    behind: behindRecordSchema.nullable(),
    node: nodeIdentitySchema,
    outcome: z.literal('refused'),
    refusal: planRefusalSchema,
  }),
  z.object({ ...plannedApply, outcome: z.literal('plan-changed') }),
  z.object({ ...plannedApply, outcome: z.literal('nothing-to-do') }),
  z.object({ ...plannedApply, held: z.array(heldOperationSchema), outcome: z.literal('held') }),
  z.object({
    ...plannedApply,
    held: z.array(heldOperationSchema),
    outcome: z.literal('pushed'),
    run: runIdentitySchema,
  }),
  z.object({ ...plannedApply, outcome: z.literal('not-pushed'), refusal: applyRefusalSchema }),
]);

export type ApplyAnswer = WireOf<typeof applyAnswerSchema>;

/** The hold a network change left on a Node: no apply starts there until an operator clears it. */
export const networkHoldSchema = z.object({
  /** Why it holds, and what clears it. */
  detail: z.string(),
  operation: z.string(),
  /** The run that made the change, which the Hub may not hold. */
  run: runIdentitySchema,
});

export type NetworkHoldView = WireOf<typeof networkHoldSchema>;

/** The most runs the state answer lists. */
export const stateRunsLimit = 10;

/**
 * A capture source's latest capture as the Hub holds it: `ok` for a result that is not a failure,
 * `failed`, `missing` when the Node's current log has reported none, and `unreadable` for a
 * stored result the Hub cannot read as one.
 */
export const providerOutcomeSchema = z.enum(['ok', 'failed', 'missing', 'unreadable']);

/**
 * One capture source's latest capture outcome, as the state answer gives it. `provider` names the
 * source: the field keeps the name it had before capture sources were named, since an answer only
 * grows.
 */
export const providerStateSchema = z.object({
  outcome: providerOutcomeSchema,
  provider: z.string(),
});

/** The versions a Node's last report named: its Agent's, and its CLI's when it named one. */
export const reportedVersionsSchema = z.object({ agent: z.string(), cli: z.string().optional() });

/** A run in the state answer: how it ended, with how many operations ended each way. */
export const runSummarySchema = z.object({
  counts: z.object({
    completed: z.number().int(),
    failed: z.number().int(),
    /** Operations not yet ended: pending or working. */
    other: z.number().int(),
    skipped: z.number().int(),
  }),
  endedAt: z.string().optional(),
  outcome: runOutcomeSchema,
  reason: recordedOperationSchema.shape.reason,
  recordedAt: z.string(),
  run: runIdentitySchema,
});

export type RunSummary = WireOf<typeof runSummarySchema>;

/**
 * The state request's answer: what the Hub holds about the caller's Node, without the observed
 * contents of its state.
 */
export const stateAnswerSchema = z.object({
  behind: behindRecordSchema.nullable(),
  /**
   * The Node's latest drift snapshot, or absent when its Agent has never
   * re-checked. A Hub before drift names none.
   */
  drift: nodeDriftSchema.optional(),
  /** The facts of the Node's last report, or null for a Node that has never reported. */
  lastReport: z
    .object({
      heardAt: z.string(),
      home: z.string().optional(),
      intervalSeconds: z.number(),
      platform: z.string().optional(),
      problem: z.string().optional(),
      versions: reportedVersionsSchema,
    })
    .nullable(),
  /** Absent when the Hub knows of no hold, and from a Hub before this field. */
  networkHold: networkHoldSchema.optional(),
  node: nodeIdentitySchema,
  packages: packageState.optional(),
  providers: z.array(providerStateSchema),
  /** The Node's latest runs, newest first, at most `stateRunsLimit`. */
  runs: z.array(runSummarySchema),
  /**
   * The jobs that no schedule starts on the Node: one whose change or removal did not finish, and
   * one the Hub expects that the Node does not hold. Absent when there is none, when the Hub does
   * not know the Node's jobs, and from a Hub before this field.
   */
  unscheduledJobs: z.array(z.string()).optional(),
  /**
   * Where bringing the Node to the Hub's version stands, such as `operator` when it needs one, with
   * what to do. Absent when there is nothing to say, and from a Hub before this field.
   */
  update: z.object({ detail: z.string(), state: z.string() }).optional(),
});

export type StateAnswer = WireOf<typeof stateAnswerSchema>;
