import type { Database } from 'bun:sqlite';

import { logIdentitySchema } from '@handspike/api/identity.js';
import type { LogIdentity, NodeIdentity } from '@handspike/api/identity.js';
import { runOperationSchema } from '@handspike/api/run.js';
import type { RunOperation } from '@handspike/api/run.js';
import { HostNotFoundError } from '@handspike/engine/fleet/repo.js';
import type { Formula, Operation } from '@handspike/engine/formula/formula.js';
import { describeOperation } from '@handspike/engine/formula/run.js';
import { builtInFormulas } from '@handspike/engine/formulas/index.js';
import { plan, planners } from '@handspike/engine/plan/index.js';
import { planRun } from '@handspike/engine/plan/run.js';
import type { Change } from '@handspike/engine/plan/types.js';

import { lastReports, nodeStateStore } from '../database/stores.js';
import { composeNode } from '../fleet-node.js';
import { observationsFromState } from './observations.js';

// The Hub's plan for one Node (ADR-0031): what the Node's composed configuration changes on it, from
// the state it last reported, and the run of operations that carries the changes out. A plan is
// plain JSON and carries no operation's inputs, which can hold secret values.

/** Who asked for the plan: an operator applying, or a report from the Node's Agent. */
export type StartedBy = 'operator' | 'report';

/** One change the plan finds, without the operation or file text the engine's change carries. */
export type PlanRow = {
  readonly provider: string;
  readonly action: Change['action'];
  readonly item: string;
  readonly detail: string;
};

export type PlannedOperation = {
  readonly operation: RunOperation;
  /** What the formula says the operation does, redacted. */
  readonly description: string;
};

/** Why an operation of the run is not sent. */
export type HoldReason =
  | { readonly kind: 'attended' }
  | { readonly kind: 'formula-not-held'; readonly formula: string; readonly version: number }
  | { readonly kind: 'requires-held'; readonly operation: string };

export type HeldOperation = {
  readonly id: string;
  readonly description: string;
  readonly reason: HoldReason;
};

export type NodePlan = {
  readonly node: NodeIdentity;
  readonly plannedAt: string;
  /** The Node's state the plan was made from: its current log and the last sequence folded in. */
  readonly basis: { readonly log: LogIdentity; readonly sequence: number };
  readonly changes: readonly PlanRow[];
  /** The changes that have no operation: the Hub reports them and cannot apply them. */
  readonly cannotApply: readonly PlanRow[];
  readonly run: readonly PlannedOperation[];
  readonly held: readonly HeldOperation[];
};

/** Why the Hub makes no plan for a Node. */
export type PlanRefusal =
  | { readonly kind: 'not-declared'; readonly detail: string }
  | { readonly kind: 'never-reported' }
  | { readonly kind: 'no-home' }
  | {
      readonly kind: 'platform-mismatch';
      readonly declared: 'darwin' | 'debian';
      readonly reported: string | undefined;
    }
  | { readonly kind: 'state-incomplete'; readonly missing: readonly string[] }
  /** The Node's latest capture of these providers failed, so what they cover would read as missing. */
  | { readonly kind: 'capture-failed'; readonly providers: readonly string[] }
  | { readonly kind: 'state-unreadable'; readonly detail: string }
  | { readonly kind: 'planning-failed'; readonly detail: string };

export type PlanOutcome =
  | { readonly kind: 'planned'; readonly plan: NodePlan }
  | { readonly kind: 'refused'; readonly refusal: PlanRefusal };

export type PlanContext = {
  readonly database: Database;
  /** The Hub's checkout of the Fleet configuration. */
  readonly checkout: string;
  /** The Hub's time, an instant in `toISOString` form. */
  readonly now: () => string;
  /** The formulas the Hub describes and classifies operations by; the engine's by default. */
  readonly formulas?: ReadonlyMap<string, Formula>;
};

/** The providers the Hub plans: every planner but the one for `handspike.binary`, which the Hub leaves out. */
export const hubPlannedProviders: readonly string[] = planners
  .map((planner) => planner.provider)
  .filter((provider) => provider !== 'handspike');

/** The operating system a Node's declared `os` reports as its platform. */
const platformOf = { darwin: 'darwin', debian: 'linux' } as const;

const rowOf = ({ action, detail, item, provider }: Change): PlanRow => ({
  action,
  detail,
  item,
  provider,
});

/** Whether an operation needs a person: its formula wants more than the user account, or it says so. */
export function isAttended(op: Operation, formulas: ReadonlyMap<string, Formula>): boolean {
  const privilege = formulas.get(op.formula)?.privilege;
  return op.attended === true || privilege !== 'user';
}

/**
 * Splits `ops` into the ones to send and the ones held back. An operation `reasonFor` gives a
 * reason for is held, and so is each operation that requires a held one, directly or through
 * others, as `requires-held` naming the held operation it requires. The order of `ops` is kept.
 */
export function holdBack(
  ops: readonly RunOperation[],
  reasonFor: (op: RunOperation) => HoldReason | undefined,
): { run: RunOperation[]; held: { id: string; reason: HoldReason }[] } {
  const reasons = new Map<string, HoldReason>();
  for (const op of ops) {
    const reason = reasonFor(op);
    if (reason !== undefined) {
      reasons.set(op.id, reason);
    }
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const op of ops) {
      const blocker = op.requires.find((id) => reasons.has(id));
      if (!reasons.has(op.id) && blocker !== undefined) {
        reasons.set(op.id, { kind: 'requires-held', operation: blocker });
        changed = true;
      }
    }
  }
  return {
    held: ops.flatMap((op) => {
      const reason = reasons.get(op.id);
      return reason === undefined ? [] : [{ id: op.id, reason }];
    }),
    run: ops.filter((op) => !reasons.has(op.id)),
  };
}

/** Whether the plan sends nothing and holds nothing: the Node matches its configuration. */
export const nothingLeftToDo = (p: NodePlan): boolean => p.run.length === 0 && p.held.length === 0;

const refused = (refusal: PlanRefusal): PlanOutcome => ({ kind: 'refused', refusal });

/**
 * Plans for `node` from its composed configuration, its stored state, and the home folder and
 * platform its last report named (ADR-0031). Refuses, with the reason, for a Node the
 * configuration does not declare, one that never reported or named no home, one whose platform is
 * not its declared operating system, one whose state lacks a provider's result or cannot be read,
 * one whose latest capture of a provider failed, and a configuration the planners cannot plan. Changes nothing. For a plan `startedBy` a report,
 * every attended operation is held; for an operator's, it is sent.
 */
export async function planNode(
  context: PlanContext,
  node: NodeIdentity,
  startedBy: StartedBy,
): Promise<PlanOutcome> {
  const plannedAt = context.now();
  const formulas = context.formulas ?? builtInFormulas;
  try {
    return await planFor(context, formulas, node, startedBy, plannedAt);
  } catch (error) {
    return refused({
      detail: error instanceof Error ? error.message : String(error),
      kind: 'planning-failed',
    });
  }
}

async function planFor(
  { checkout, database }: PlanContext,
  formulas: ReadonlyMap<string, Formula>,
  node: NodeIdentity,
  startedBy: StartedBy,
  plannedAt: string,
): Promise<PlanOutcome> {
  let composed;
  try {
    composed = await composeNode(checkout, node);
  } catch (error) {
    if (error instanceof HostNotFoundError) {
      return refused({ detail: error.message, kind: 'not-declared' });
    }
    throw error;
  }
  const reported = lastReports(database).get(node);
  const stored = nodeStateStore(database).get(node);
  if (reported === undefined || stored === undefined) {
    return refused({ kind: 'never-reported' });
  }
  if (reported.home === undefined) {
    return refused({ kind: 'no-home' });
  }
  const declared = composed.host.os;
  if (reported.platform !== platformOf[declared]) {
    return refused({ declared, kind: 'platform-mismatch', reported: reported.platform });
  }
  const observed = observationsFromState(stored.state);
  if (observed.kind === 'incomplete') {
    return refused({ kind: 'state-incomplete', missing: observed.missing });
  }
  if (observed.kind === 'unreadable') {
    return refused({ detail: observed.detail, kind: 'state-unreadable' });
  }
  const failed = [...observed.observations.values()]
    .filter((outcome) => outcome.status === 'failed')
    .map((outcome) => outcome.provider);
  if (failed.length > 0) {
    return refused({ kind: 'capture-failed', providers: failed });
  }
  const changes = await plan(composed, observed.observations, hubPlannedProviders, reported.home);
  const operations = planRun(changes, hubPlannedProviders);
  const attended = new Set(operations.filter((op) => isAttended(op, formulas)).map((op) => op.id));
  const described = new Map(operations.map((op) => [op.id, describeOperation(formulas, op)]));
  const toSend = operations.map((op) =>
    runOperationSchema.parse({
      ...op,
      attended: attended.has(op.id),
      barrier: op.barrier === true,
    }),
  );
  const heldFormulas = new Set(reported.formulas.map(({ name, version }) => `${name}\n${version}`));
  const split = holdBack(toSend, (op): HoldReason | undefined => {
    if (!heldFormulas.has(`${op.formula}\n${op.formulaVersion}`)) {
      return { formula: op.formula, kind: 'formula-not-held', version: op.formulaVersion };
    }
    return startedBy === 'report' && op.attended ? { kind: 'attended' } : undefined;
  });
  const descriptionOf = (id: string): string => described.get(id) ?? id;
  return {
    kind: 'planned',
    plan: {
      basis: { log: logIdentitySchema.parse(stored.log), sequence: stored.sequence ?? 0 },
      cannotApply: changes.filter((change) => change.op === undefined).map(rowOf),
      changes: changes.map(rowOf),
      held: split.held.map(({ id, reason }) => ({ description: descriptionOf(id), id, reason })),
      node,
      plannedAt,
      run: split.run.map((operation) => ({
        description: descriptionOf(operation.id),
        operation,
      })),
    },
  };
}

/** The sentence that says why the Hub makes no plan for `node`. */
export function describePlanRefusal(refusal: PlanRefusal, node: NodeIdentity): string {
  switch (refusal.kind) {
    case 'not-declared': {
      return `The Fleet configuration does not declare ${node}, so the Hub makes no plan for it: ${refusal.detail}`;
    }
    case 'never-reported': {
      return `${node} has never reported, so the Hub does not know its state and makes no plan for it.`;
    }
    case 'no-home': {
      return `${node} has reported no home folder, so the Hub cannot compare its state with its configuration and makes no plan for it.`;
    }
    case 'platform-mismatch': {
      const platform = refusal.reported === undefined ? 'no platform' : refusal.reported;
      return `${node} reports ${platform}, declares ${refusal.declared}: the Hub makes no plan for a Node that is not the machine its configuration describes.`;
    }
    case 'state-incomplete': {
      return `${node}'s current log has not yet reported ${refusal.missing.join(', ')}, so the Hub makes no plan for it until its Agent has reported every provider.`;
    }
    case 'capture-failed': {
      return `${node}'s latest capture of ${refusal.providers.join(', ')} failed, so the Hub makes no plan for it: what they cover would read as missing. The Hub plans again once a capture of them succeeds.`;
    }
    case 'state-unreadable': {
      return `The state the Hub holds for ${node} cannot be read (${refusal.detail}), so the Hub makes no plan for it.`;
    }
    case 'planning-failed': {
      return `The Hub could not plan for ${node}: ${refusal.detail}`;
    }
    default: {
      return refusal satisfies never;
    }
  }
}

/** The clause that says why an operation is held back. */
export function describeHoldReason(reason: HoldReason): string {
  switch (reason.kind) {
    case 'attended': {
      return 'it is attended, and a report never starts an attended operation';
    }
    case 'formula-not-held': {
      return `the Agent does not hold formula ${reason.formula} at version ${String(reason.version)}`;
    }
    case 'requires-held': {
      return `it requires ${reason.operation}, which is held`;
    }
    default: {
      return reason satisfies never;
    }
  }
}
