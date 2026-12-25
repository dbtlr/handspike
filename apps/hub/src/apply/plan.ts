import type { Database } from 'bun:sqlite';

import type { CredentialHash } from '@handspike/api/credential.js';
import { describeHoldReason } from '@handspike/api/describe.js';
import type { DriftReason } from '@handspike/api/drift.js';
import { logIdentitySchema } from '@handspike/api/identity.js';
import type { LogIdentity, NodeIdentity } from '@handspike/api/identity.js';
import type { HoldReason, PlanRequest, PlanView, RecipeTrace } from '@handspike/api/requests.js';
import { splitHolds } from '@handspike/api/requests.js';
import { maxRunOperations, runOperationSchema } from '@handspike/api/run.js';
import type { RunOperation } from '@handspike/api/run.js';
import { currentCaptureSourceIds } from '@handspike/engine/capture/sources/index.js';
import type { CaptureOutcome } from '@handspike/engine/capture/types.js';
import { HostNotFoundError } from '@handspike/engine/fleet/repo.js';
import { readRollouts } from '@handspike/engine/fleet/rollouts.js';
import type { ListedStage } from '@handspike/engine/fleet/rollouts.js';
import type { Formula, Operation } from '@handspike/engine/formula/formula.js';
import { describeOperation } from '@handspike/engine/formula/run.js';
import { filesFile, filesLink, otherFileThings } from '@handspike/engine/formulas/files.js';
import { builtInFormulas } from '@handspike/engine/formulas/index.js';
import { jobFormula } from '@handspike/engine/formulas/jobs.js';
import { packageFormula } from '@handspike/engine/formulas/packages.js';
import {
  checkAccount,
  scriptMoveNames,
  scriptOutputs,
  scriptOutputsThing,
  scriptStep,
  scriptThing,
} from '@handspike/engine/formulas/scripts.js';
import { settingsKey } from '@handspike/engine/formulas/settings.js';
import { policyId } from '@handspike/engine/formulas/updates.js';
import {
  passwordlessSudoSchema,
  permissionIssue,
  permissionKey,
} from '@handspike/engine/inventory/permissions.js';
import type { Inventory } from '@handspike/engine/inventory/schema.js';
import { jobState } from '@handspike/engine/jobs/schema.js';
import type { Composed } from '@handspike/engine/layers/compose.js';
import { captureScope } from '@handspike/engine/layers/root.js';
import { packageKey, packageObservation } from '@handspike/engine/packages/schema.js';
import { thingsOf, touchedBy } from '@handspike/engine/plan/declarations.js';
import { plan } from '@handspike/engine/plan/index.js';
import { planRun } from '@handspike/engine/plan/run.js';
import { observed as captured } from '@handspike/engine/plan/types.js';
import type { Change, Observations } from '@handspike/engine/plan/types.js';
import { subject as keySubject } from '@handspike/engine/settings/schema.js';
import { cliNext, sudoCommand } from '@handspike/service/sudo.js';

import { behindStore } from '../database/behind.js';
import type { AppliedWork } from '../database/behind.js';
import { nodeCredentials } from '../database/credentials.js';
import { readInventory } from '../database/inventory.js';
import { networkChecksFor, plannedRecovery } from '../database/network-hold.js';
import { pairingOf } from '../database/pairing.js';
import { releaseStore } from '../database/releases.js';
import type { StageRef } from '../database/releases.js';
import { discoveredNeeds, isRetirement } from '../database/runs.js';
import { sshRoutes } from '../database/ssh-routes.js';
import { driftStore, lastReports, nodeStateStore } from '../database/stores.js';
import { composeNode } from '../fleet-node.js';
import { stageGate } from '../rollouts/gate.js';
import type { ListedThing } from '../rollouts/gate.js';
import { readInstead } from '../rollouts/reads.js';
import { observationsFromState } from './observations.js';
import { aptElevations, connectSetup, preparePackages } from './packages.js';
import { hasFullPasswordlessSudo } from './standing-sudo.js';

// The Hub's plan for one Node: what the Node's composed configuration changes on it, from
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

type Elevation = {
  readonly elevation?: 'user' | 'sudo' | 'root' | undefined;
  readonly checkAs?: 'user' | 'root' | undefined;
  readonly needsSudo?: 'declared' | 'discovered' | undefined;
};
export type PlannedOperation = Elevation & {
  /** Why the plan sends an operation the Node's state does not call for. */
  readonly again?: DriftReason | undefined;
  /** Hub-only prerequisites for the last check before pushing. */
  readonly needsFacts?: readonly string[] | undefined;
  readonly permissionKeys?: readonly string[] | undefined;
  readonly operation: RunOperation;
  /** What the formula says the operation does, redacted. */
  readonly description: string;
  /** The plan's changes this operation carries out, which the Hub logs with the run. */
  readonly changes?: readonly PlanRow[] | undefined;
  /** Which uses and scopes placed the operation's step, when a recipe placed it. */
  readonly trace?: RecipeTrace | undefined;
};

export type { HoldReason } from '@handspike/api/requests.js';

export type HeldOperation = Elevation & {
  readonly network?: RunOperation['network'];
  readonly id: string;
  readonly description: string;
  readonly reason: HoldReason;
  /** Which uses and scopes placed the operation's step, when a recipe placed it. */
  readonly trace?: RecipeTrace | undefined;
};

export type LocalPlanRequest = PlanRequest & { readonly identity?: boolean | undefined };

export type NodePlan = {
  readonly identity?: true;
  readonly recovery?: PlanView['recovery'];
  readonly approveJobs?: boolean;
  readonly sudo?: boolean;
  /** Set when the Node's full passwordless sudo released work that needs root. */
  readonly fullPasswordlessSudo?: true;
  readonly node: NodeIdentity;
  readonly plannedAt: string;
  /** The Node's state the plan was made from: its current log and the last sequence folded in. */
  readonly basis: { readonly log: LogIdentity; readonly sequence: number };
  /** The pairing the Node had then, as `pairingOf` names it: the plan is good for no other. */
  readonly pairing: CredentialHash | undefined;
  readonly changes: readonly PlanRow[];
  /** The changes that have no operation: the Hub reports them and cannot apply them. */
  readonly cannotApply: readonly PlanRow[];
  readonly run: readonly PlannedOperation[];
  readonly held: readonly HeldOperation[];
  /** The last stages the Node missed: whether it now matches what each released. */
  readonly missed?: {
    readonly matched: readonly StageRef[];
    readonly owed: readonly StageRef[];
  };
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
  /** The Node's latest capture of these capture sources failed, so what they cover would read as missing. */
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

/** One declaration a stage lists for a Node, with the work its part has for it. */
export type PartDeclaration = Pick<ListedThing, 'name' | 'thing'> & {
  /** The ids of the operations that carry it out: none when the Node matches it. */
  readonly operations: readonly string[];
  /** The operations that would carry it out and are held, for the reason `problem` gives. */
  readonly held: readonly Pick<PlannedOperation, 'description' | 'needsSudo' | 'operation'>[];
  /** Why the Node cannot come to match it in this stage. */
  readonly problem?: string;
};

/** What a stage sends one Node, planned from the Node's latest report. */
export type PartOutcome =
  | {
      readonly kind: 'planned';
      readonly run: readonly PlannedOperation[];
      readonly declarations: readonly PartDeclaration[];
      /** The Node's state the part was planned from. */
      readonly basis: NodePlan['basis'];
    }
  | { readonly kind: 'refused'; readonly refusal: PlanRefusal };

/** A plan's context with the lists already read, whose compositions the plan then uses. */
export type PartContext = PlanContext & {
  readonly stages: readonly ListedStage[];
  /** Plans each listed step as unsettled, when what the Node last reported of it can be old. */
  readonly recheckSteps?: boolean;
};

type PlannedWithParts = {
  readonly kind: 'planned';
  readonly plan: NodePlan;
  readonly declarations: readonly PartDeclaration[];
};

/** The operating system a Node's declared `os` reports as its platform. */
const platformOf = { darwin: 'darwin', debian: 'linux' } as const;

const rowOf = ({ action, detail, item, provider }: Change): PlanRow => ({
  action,
  detail,
  item,
  provider,
});

// The operations of one script step. The read of its outputs runs the step's check, so it needs
// what the step's own operation needs.
const scriptIds = (name: string) => [scriptThing(name), scriptOutputsThing(name)];

/**
 * The trace of each operation a recipe placed: its steps, and its files, links and keys. A
 * producer's output read keeps its own prerequisites. Only its down waits for consumers.
 */
function recipeTraces(
  { placements, scripts, nativePlacements, keys, packages }: Composed,
  operations: readonly Operation[],
) {
  const traces = new Map<string, RecipeTrace>();
  // An operation's id is its formula and its subject: a destination, or a key in its file.
  for (const [path, trace] of nativePlacements?.files ?? []) {
    traces.set(`${filesFile.name}:${path}`, trace).set(`${filesLink.name}:${path}`, trace);
  }
  for (const [name, trace] of nativePlacements?.keys ?? []) {
    const key = keys?.get(name);
    if (key) {
      traces.set(`${settingsKey.name}:${keySubject(key)}`, trace);
    }
  }
  // A job is named on the Node by its name, which no use builds from its own name.
  for (const [name, trace] of nativePlacements?.jobs ?? []) {
    traces.set(`${jobFormula.name}:${name}`, trace);
  }
  // A package keeps its identity on the Node. Every use that declares it, and every scope of
  // `packages.yaml` that declares it the same way, shows in its trace.
  for (const [key, { placements: declaring, declaredIn }] of packages?.sources ?? []) {
    const [first, ...others] = declaring;
    if (first) {
      traces.set(`${packageFormula.name}:${key}`, {
        ...first,
        ...(others.length ? { also: others.map(({ at, uses }) => ({ at, uses })) } : {}),
        ...(declaredIn.length ? { declaredIn } : {}),
      });
    }
  }
  if (!placements.size) {
    return traces;
  }
  const steps = new Map([...scripts.values()].map((step) => [scriptThing(step.name), step]));
  const requirements = new Map(operations.map(({ id, requires }) => [id, requires]));
  // A move of a step's kept check is traced to the uses that place the step under its new name.
  for (const { id } of operations) {
    const move = scriptMoveNames(id);
    const trace = move === undefined ? undefined : placements.get(move.to);
    if (trace !== undefined) {
      traces.set(id, { ...trace, requires: [] });
    }
  }
  for (const [name, trace] of placements) {
    const id = scriptThing(name);
    const read = scriptOutputsThing(name);
    traces.set(id, trace);
    if (!requirements.has(read)) {
      continue;
    }
    traces.set(read, trace);
    const requires = [...trace.requires];
    for (const required of requirements.get(id) ?? []) {
      const consumer = steps.get(required);
      if (consumer?.state !== 'absent') {
        continue;
      }
      const binding = Object.entries(consumer.inputs).find(
        ([, input]) => typeof input !== 'string' && input.step === name,
      );
      if (binding) {
        const at = placements.get(consumer.name)?.at ?? `scripts.yaml: ${consumer.name}`;
        requires.push({ step: consumer.name, through: [`${at}.inputs.${binding[0]}`] });
      }
    }
    traces.set(id, { ...trace, requires });
  }
  return traces;
}

/** Use the same prerequisites at plan time and immediately before pushing.
 * Only read inventory for work that needs it. Historical answers never release a hold. */
export function inventoryCheck(database: Database, node: NodeIdentity) {
  let inventory: Inventory | null | undefined;
  return ({
    needsFacts,
    permissionKeys,
  }: Pick<PlannedOperation, 'needsFacts' | 'permissionKeys'> = {}): HoldReason | undefined => {
    if (!needsFacts?.length && !permissionKeys?.length) {
      return undefined;
    }
    if (inventory === undefined) {
      const stored = readInventory(database, node);
      inventory = stored && !stored.failedAt ? stored.inventory : null;
    }
    const missing = needsFacts?.find((name) => {
      const answer = inventory?.facts[name];
      return !answer || answer.status === 'unknown';
    });
    if (missing) {
      return { fact: missing, kind: 'requires-held', operation: `inventory:${missing}` };
    }
    for (const [index, key] of (permissionKeys ?? []).entries()) {
      const answer = inventory?.passwordlessSudo?.[key];
      if (answer !== 'allowed') {
        return {
          kind: 'requires-held',
          operation: permissionIssue(index, answer),
          sudoPermission: answer ?? 'missing',
        };
      }
    }
    return undefined;
  };
}

/** What a procedure lacks for the connection checks that follow a network change on `node`, if any. */
export function networkChecksProblem(
  database: Database,
  node: NodeIdentity,
  checks: RunOperation['network'],
): string | undefined {
  if (checks === 'access') {
    return `the operator's administrator identity file, and a procedure takes none. Make that change with handspike-hub node apply ${node} --identity-file FILE`;
  }
  return checks === 'adoption' && sshRoutes(database).get(node)?.managedAccount === undefined
    ? `the managed account for its SSH login, which the Hub does not know. To record it, adopt it again with handspike-hub node adopt`
    : undefined;
}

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

/** Whether an operation of the run only starts checking what the Node already matches. */
const startsCheck = ({ changes }: NodePlan['run'][number]): boolean =>
  changes?.every(({ action }) => action === 'monitor') === true;

/**
 * The ids of what an apply of the plan owes the Node, and of what waits for a stage of a procedure. A
 * drift check to start is neither: the Node already matches.
 */
export function workOf({ held, run }: Pick<NodePlan, 'held' | 'run'>): AppliedWork {
  const { owed, staged } = splitHolds(held);
  const sent = run.filter((entry) => !startsCheck(entry));
  return {
    owed: [...sent.map(({ operation }) => operation.id), ...owed.map(({ id }) => id)],
    staged: staged.map(({ id }) => id),
  };
}

/** Whether an apply is done with the Node: what is left, if anything, waits for a stage. */
export const nothingOwed = (p: NodePlan): boolean =>
  p.run.length === 0 && splitHolds(p.held).owed.length === 0;

/** Whether all the plan sends is the start of drift checks, which leaves the Node owed nothing. */
export const onlyStartsChecks = ({ held, run }: NodePlan): boolean =>
  run.length > 0 && run.every(startsCheck) && splitHolds(held).owed.length === 0;

const refused = (refusal: PlanRefusal) => ({ kind: 'refused' as const, refusal });

/**
 * Plans for `node` from its composed configuration, its stored state, and the home folder and
 * platform its last report named. Refuses, with the reason, for a Node the
 * configuration does not declare, one that never reported or named no home, one whose platform is
 * not its declared operating system, one whose state lacks a capture source's result or cannot be read,
 * one whose latest capture of a source failed, and a configuration the planners cannot plan. Changes nothing. For a plan `startedBy` a report,
 * every attended operation is held. An operator can authorize sudo and recurring commands separately.
 */
export async function planNode(
  context: PlanContext,
  node: NodeIdentity,
  startedBy: StartedBy,
  request: LocalPlanRequest = {},
): Promise<PlanOutcome> {
  const plannedAt = context.now();
  const formulas = context.formulas ?? builtInFormulas;
  try {
    const planned = await planFor(
      context,
      formulas,
      node,
      startedBy,
      plannedAt,
      startedBy === 'operator' ? request : {},
    );
    return planned.kind === 'refused' ? planned : { kind: 'planned', plan: planned.plan };
  } catch (error) {
    return refused({
      detail: error instanceof Error ? error.message : String(error),
      kind: 'planning-failed',
    });
  }
}

/**
 * Plans the part of `stage` for `node`: only operations on what the stage lists for it, and the reads
 * of outputs they take from settled steps outside the list. It holds nothing for the stage itself, so
 * it reads the same before the stage releases, as a preview, and after. The approval of the procedure
 * stands in for each approval an apply would ask for, and sudo gets no password. A preview names the
 * stages that come `earlier`, whose work is done when this one runs. Changes nothing.
 */
export async function planPart(
  context: PartContext,
  node: NodeIdentity,
  stage: StageRef,
  earlier: readonly StageRef[] = [],
): Promise<PartOutcome> {
  const formulas = context.formulas ?? builtInFormulas;
  try {
    const request = { approveJobs: true };
    const at = context.now();
    const planned = await planFor(context, formulas, node, 'operator', at, request, stage, earlier);
    if (planned.kind === 'refused') {
      return planned;
    }
    const { basis, run } = planned.plan;
    return { basis, declarations: planned.declarations, kind: 'planned', run };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { kind: 'refused', refusal: { detail, kind: 'planning-failed' } };
  }
}

async function planFor(
  { checkout, database, recheckSteps = false, stages }: PlanContext & Partial<PartContext>,
  formulas: ReadonlyMap<string, Formula>,
  node: NodeIdentity,
  startedBy: StartedBy,
  plannedAt: string,
  { approveJobs = false, identity = false, sudo = false }: LocalPlanRequest,
  part?: StageRef,
  earlier: readonly StageRef[] = [],
): Promise<ReturnType<typeof refused> | PlannedWithParts> {
  // Read before all the plan is made from, so that none of it is of a later pairing.
  const pairing = pairingOf(database, node);
  let composed;
  try {
    // Planning adds package setup to the steps, which must not reach another plan of the reading.
    const read = stages?.find((each) => each.nodes.has(node))?.nodes.get(node)?.composed;
    composed =
      read === undefined
        ? await composeNode(checkout, node)
        : { ...read, scripts: new Map(read.scripts) };
  } catch (error) {
    if (error instanceof HostNotFoundError) {
      return refused({ detail: error.message, kind: 'not-declared' });
    }
    throw error;
  }
  // Every plan reads every procedure's lists, and none is made while one of them cannot be read.
  const gate = stageGate(
    database,
    stages ?? (await readRollouts(checkout, new Map([[node, composed]]))),
    node,
  );
  const mine = new Map(part && gate.listed(part).map((each) => [each.thing, each]));
  const inPart = (op: Operation) => touchedBy(op).some(({ thing }) => mine.has(thing));
  const early = new Set(earlier.flatMap((stage) => gate.listed(stage).map(({ thing }) => thing)));
  const reported = lastReports(database).get(node);
  const stored = nodeStateStore(database).get(node);
  // What a machine reported under an earlier pairing says nothing of the one paired now.
  const pairedAt = nodeCredentials(database).node(node)?.pairedAt ?? '';
  if (reported === undefined || stored === undefined || reported.heardAt < pairedAt) {
    return refused({ kind: 'never-reported' });
  }
  if (reported.home === undefined) {
    return refused({ kind: 'no-home' });
  }
  const declared = composed.host.os;
  if (reported.platform !== platformOf[declared]) {
    return refused({ declared, kind: 'platform-mismatch', reported: reported.platform });
  }
  const captureSourceIds = currentCaptureSourceIds(stored.state);
  const observed = observationsFromState(
    stored.state,
    captureSourceIds.filter((id) => id !== 'keys' || composed.keys?.size),
  );
  if (observed.kind === 'incomplete') {
    return refused({ kind: 'state-incomplete', missing: observed.missing });
  }
  if (observed.kind === 'unreadable') {
    return refused({ detail: observed.detail, kind: 'state-unreadable' });
  }
  // A failed capture of a capture source the Hub no longer has, stored before it was removed, is never
  // captured again, so it does not hold the plan back.
  const failed = [...observed.observations.values()]
    .filter((outcome) => outcome.status === 'failed' && captureSourceIds.includes(outcome.provider))
    .map((outcome) => outcome.provider);
  if (failed.length > 0) {
    return refused({ kind: 'capture-failed', providers: failed });
  }
  const finishingRun = startedBy === 'report' ? behindStore(database).get(node)?.run : undefined;
  const discovered = discoveredNeeds(database, node);
  const packages = packageObservation.safeParse(captured(observed.observations, 'packages')).data;
  for (const subject of packages?.needsSudo ?? []) {
    discovered.set(subject, packageFormula.name);
  }
  const inspection = composed.packages?.items.length ? readInventory(database, node) : undefined;
  const setup = preparePackages(
    composed,
    observed.observations,
    inspection && !inspection.failedAt ? inspection.inventory : undefined,
    reported.home,
  );
  // The planner plans a step in this map as unsettled, whatever the Node last reported of it.
  const unproven = new Map(discovered);
  for (const { declaration, thing } of recheckSteps ? mine.values() : []) {
    if (declaration?.kind === 'step') {
      unproven.set(thing, scriptStep.name);
    }
  }
  const heldFormulas = new Set(reported.formulas.map(({ name, version }) => `${name}\n${version}`));
  // A change the Agent can take two ways, such as a renamed step's check, is planned the way the
  // Agent holds a formula for.
  const found = await plan(
    composed,
    observed.observations,
    undefined,
    reported.home,
    finishingRun,
    unproven,
    ({ name, version }) => heldFormulas.has(`${name}\n${version}`),
    (op) => gate.hold(op, part && [part]) !== undefined,
  );
  const lost = startedBy === 'operator' ? versionLostThings(database, node) : unreported;
  const again = await againChanges(
    composed,
    reported.home,
    found,
    lost.things,
    observed.observations,
  );
  const everything = [...found, ...again.changes, ...lostLeftOut(lost.leftOut)];
  // The Node already matches what such an operation is for, so it is no work of a stage.
  const checkOnly = new Set(
    everything.flatMap((change) => (change.op && change.checkOnly ? [change.op.id] : [])),
  );
  const all = everything.filter((change) => part === undefined || !change.checkOnly);
  const waitsForStage = (op: Operation) =>
    checkOnly.has(op.id) ? undefined : gate.hold(op, part && [part]);
  connectSetup(all, setup);
  // A settled step that waits for its stage still supplies its consumers, and never runs its apply.
  const changes = readInstead(
    all,
    (op) => waitsForStage(op) !== undefined || (part !== undefined && !inPart(op)),
  );
  const { operations, outside } =
    part === undefined
      ? { operations: planRun(changes), outside: new Set<string>() }
      : partOf(planRun(changes), inPart, (op) =>
          touchedBy(op).some(({ thing }) => early.has(thing)),
        );
  const missed = releaseStore(database).missed(node);
  const unsettled = new Set(
    all.flatMap((change) =>
      change.recheckOnly === undefined && !change.checkOnly ? thingsOf(change) : [],
    ),
  );
  const attended = new Set(operations.filter((op) => isAttended(op, formulas)).map((op) => op.id));
  const packagesChangingNetwork = new Set(
    composed.packages?.items
      .filter((item) => item.changesNetwork)
      .map((item) => `${packageFormula.name}:${packageKey(item)}`),
  );
  const network = new Map<string, RunOperation['network']>();
  for (const op of operations) {
    if (
      !isRetirement(op) &&
      (packagesChangingNetwork.has(op.id) || formulas.get(op.formula)?.changesNetwork?.(op.inputs))
    ) {
      network.set(op.id, networkChecksFor(database, node));
      attended.add(op.id);
    }
  }
  const needs = new Map<string, 'declared' | 'discovered'>();
  const needsJobApproval = new Set<string>();
  for (const op of operations) {
    if (discovered.get(op.id) === op.formula && !isRetirement(op)) {
      needs.set(op.id, 'discovered');
    }
    if (op.formula === jobFormula.name) {
      const { job, system } = jobFormula.inputs.parse(op.inputs);
      if (system) {
        needs.set(op.id, 'declared');
      }
      if (job?.account !== undefined) {
        needsJobApproval.add(op.id);
      }
    }
  }
  for (const step of composed.scripts.values()) {
    // Standing rules for each command a step lists stand in for the authorization of its sudo
    // calls: the step is held until the Node allows them all.
    const listed = step.elevation === 'sudo' && step.passwordlessSudo?.length;
    if (step.elevation && step.elevation !== 'user' && !listed) {
      for (const id of scriptIds(step.name)) {
        needs.set(id, 'declared');
      }
    }
  }
  // apt changes run through sudo; under `apt.elevation: sudo` that is a need known at planning.
  const apt = aptElevations(composed, operations, changes);
  for (const [id, elevation] of apt) {
    if (elevation === 'sudo') {
      needs.set(id, 'declared');
    }
  }
  // Full passwordless sudo meets a need, which leaves the work routine. One found by an earlier run
  // waits for an operator's apply, so catch-up never repeats work that failed for want of sudo.
  const met = operations.filter(
    (op) => needs.has(op.id) && (startedBy === 'operator' || discovered.get(op.id) !== op.formula),
  );
  const released = met.length > 0 && hasFullPasswordlessSudo(database, node);
  if (released) {
    for (const { id } of met) {
      needs.delete(id);
    }
  }
  for (const id of needs.keys()) {
    attended.add(id);
  }
  const choices = new Map<
    string,
    { checkAs: 'user' | 'root'; elevation: 'user' | 'sudo' | 'root' }
  >([
    ...[...composed.scripts.values()].flatMap((step) =>
      scriptIds(step.name).map(
        (id) => [id, { checkAs: checkAccount(step), elevation: step.elevation ?? 'user' }] as const,
      ),
    ),
    ...[...apt].map(([id, elevation]) => [id, { checkAs: 'user', elevation }] as const),
  ]);
  const checksChanged = new Map(
    changes.flatMap(({ action, checkOnly: only, item, op }) =>
      op && only
        ? [[op.id, `${action === 'monitor' ? 'start' : 'stop'} checking ${item} for drift`]]
        : [],
    ),
  );
  const described = new Map(
    operations.map((op) => {
      const checks = network.get(op.id);
      const detail = checksChanged.get(op.id) ?? describeOperation(formulas, op);
      // A procedure's plan says itself what follows a network change.
      if (!checks || part !== undefined) {
        return [op.id, detail] as const;
      }
      const ssh = {
        access: ' and a fresh SSH login (use handspike-hub node apply --identity-file FILE)',
        adoption: ' and a fresh SSH login',
        agent: '',
      }[checks];
      return [
        op.id,
        `${detail}. Review the plan and supply --digest. After a change, wait for a fresh Agent connection and a successful Hub call${ssh}.`,
      ] as const;
    }),
  );
  const toSend = operations.map((op) =>
    runOperationSchema.parse({
      ...op,
      attended: attended.has(op.id),
      barrier: network.has(op.id) || op.barrier === true,
      ...(network.has(op.id) && { network: network.get(op.id) }),
    }),
  );
  const requirements = new Map(
    [...composed.scripts.values()].flatMap((step) =>
      scriptIds(step.name).map(
        (id) =>
          [
            id,
            {
              needsFacts: step.needsFacts,
              permissionKeys: step.passwordlessSudo?.map(permissionKey),
            },
          ] as const,
      ),
    ),
  );
  const holds = new Map(
    changes.flatMap(({ op, hold }) => (op && hold ? [[op.id, hold] as const] : [])),
  );
  const inventoryHold = inventoryCheck(database, node);
  // The Agent receives no standing checks if the combined selection exceeds the wire limit.
  const checks = captureScope(composed).passwordlessSudo;
  const overLimit = checks && !passwordlessSudoSchema.safeParse(checks).success;
  // Propagate missing prerequisites first. Authorization cannot release those holds.
  const prerequisites = holdBack(toSend, (op): HoldReason | undefined => {
    const waits: HoldReason | undefined = outside.has(op.id)
      ? { kind: 'requires-held', operation: op.id }
      : waitsForStage(op);
    if (waits !== undefined) {
      return waits;
    }
    if (!heldFormulas.has(`${op.formula}\n${op.formulaVersion}`)) {
      return { formula: op.formula, kind: 'formula-not-held', version: op.formulaVersion };
    }
    if (op.network === 'access' && !identity) {
      return {
        kind: 'requires-held',
        operation: `a readable administrator identity file. Use handspike-hub node plan ${node} --identity-file FILE and node apply with the same option and --digest`,
      };
    }
    if (op.network === 'adoption' && sshRoutes(database).get(node)?.managedAccount === undefined) {
      return {
        kind: 'requires-held',
        operation: `the missing managed account for SSH verification on ${node} (adopt it again to record it)`,
      };
    }
    if (op.id === policyId && startedBy === 'report') {
      return {
        kind: 'requires-held',
        operation:
          'packages:update:the previous policy stays in effect until an operator can apply again',
      };
    }
    if (
      op.id === policyId &&
      composed.packages?.items.some((item) => item.autoUpdate) &&
      !heldFormulas.has(`${packageFormula.name}\n${packageFormula.version}`)
    ) {
      return {
        formula: packageFormula.name,
        kind: 'formula-not-held',
        version: packageFormula.version,
      };
    }
    const hold = holds.get(op.id);
    if (hold) {
      return { kind: 'requires-held', operation: hold };
    }
    const required = requirements.get(op.id);
    if (part !== undefined) {
      // Sudo decides itself: a procedure warns, and sends the work without a password.
      return inventoryHold({ needsFacts: required?.needsFacts });
    }
    if (overLimit && required?.permissionKeys?.length) {
      return {
        kind: 'requires-held',
        operation:
          'Reduce passwordlessSudo across this Node’s selected steps to at most 16 distinct commands and 16 KiB of JSON, then plan again.',
        sudoPermission: 'missing',
      };
    }
    return inventoryHold(required);
  });
  const blocked = new Map(prerequisites.held.map(({ id, reason }) => [id, reason]));
  const split = holdBack(toSend, (op) => {
    const reason = blocked.get(op.id);
    if (reason) {
      return reason;
    }
    // The previous permission could undo a new pin before its withdrawal reaches the Agent.
    if (op.formula === packageFormula.name && blocked.has(policyId)) {
      return { kind: 'requires-held', operation: policyId };
    }
    if (!approveJobs && needsJobApproval.has(op.id)) {
      return {
        jobApproval: true,
        kind: 'requires-held',
        operation: 'approval to install a recurring command as another account',
      };
    }
    return (!sudo && part === undefined && needs.has(op.id)) ||
      (startedBy === 'report' && op.attended)
      ? { kind: 'attended' }
      : undefined;
  });
  const omitted = split.held.some(
    ({ id, reason }) =>
      (reason.kind === 'attended' && needs.has(id)) ||
      (reason.kind === 'requires-held' &&
        (reason.sudoPermission !== undefined || reason.rollout !== undefined)),
  )
    ? unusedChecks(changes, split.run)
    : new Set<string>();
  const noRoom = checksBeyondOneRun(
    changes,
    split.run.filter(({ id }) => !omitted.has(id)),
  );
  for (const id of noRoom) {
    omitted.add(id);
  }
  const rows = [
    ...changes.filter(({ op }) => !op || !omitted.has(op.id)),
    ...checksLeftOut(noRoom.length),
  ];
  const descriptionOf = (id: string): string => described.get(id) ?? id;
  const traced = recipeTraces(composed, operations);
  const carriedBy = Map.groupBy(changes, ({ op }) => op?.id);
  const declare = ({ name, thing }: ListedThing): PartDeclaration => {
    const acts = new Set(
      operations.flatMap((op) =>
        touchedBy(op).some((each) => each.thing === thing) ? [op.id] : [],
      ),
    );
    const held = new Map(
      split.held.flatMap(({ id, reason }) => (acts.has(id) ? [[id, reason] as const] : [])),
    );
    const [reason] = held.values();
    const left = changes.find((change) => !change.op && thingsOf(change).includes(thing));
    const problem =
      reason === undefined ? left?.detail : describePartHold(reason, node, outside, described);
    return {
      held: toSend
        .filter(({ id }) => held.has(id))
        .map((operation) => ({
          description: descriptionOf(operation.id),
          needsSudo: needs.get(operation.id),
          operation,
        })),
      name,
      operations: split.run.flatMap(({ id }) => (acts.has(id) ? [id] : [])),
      ...(problem !== undefined && { problem }),
      thing,
    };
  };
  const declarations = [...mine.values()].map(declare);
  return {
    declarations,
    kind: 'planned',
    plan: {
      ...(identity && { identity: true as const }),
      approveJobs,
      basis: { log: logIdentitySchema.parse(stored.log), sequence: stored.sequence ?? 0 },
      cannotApply: rows.filter((change) => change.op === undefined).map(rowOf),
      changes: rows.map(rowOf),
      ...(released && { fullPasswordlessSudo: true as const }),
      held: split.held.map(({ id, reason }) => ({
        ...choices.get(id),
        ...(network.has(id) && { network: network.get(id) }),
        description: descriptionOf(id),
        id,
        needsSudo: reason.kind === 'attended' ? needs.get(id) : undefined,
        reason,
        trace: traced.get(id),
      })),
      ...(missed.length > 0 && {
        missed: {
          matched: missed.filter((stage) => gate.matches(stage, unsettled)),
          owed: missed.filter((stage) => !gate.matches(stage, unsettled)),
        },
      }),
      node,
      pairing,
      plannedAt,
      recovery: plannedRecovery(database, node),
      run: split.run
        .filter(({ id }) => !omitted.has(id))
        .map((operation) => ({
          again: again.ids.has(operation.id) ? ('formula-version-lost' as const) : undefined,
          changes: carriedBy.get(operation.id)?.map(rowOf),
          checkAs: choices.get(operation.id)?.checkAs,
          description: descriptionOf(operation.id),
          elevation: choices.get(operation.id)?.elevation,
          needsFacts: requirements.get(operation.id)?.needsFacts,
          needsSudo: needs.get(operation.id),
          operation,
          permissionKeys: requirements.get(operation.id)?.permissionKeys,
          trace: traced.get(operation.id),
        })),
      sudo,
    },
  };
}

/**
 * The operations of a stage's part among `operations`: those `inPart` names, the reads of outputs
 * they take, and what else they wait for. That last is work outside the list that is not settled,
 * so it is never sent, and `outside` holds what waits for it. `delivered` names work that another
 * stage has done by then.
 */
function partOf(
  operations: readonly Operation[],
  inPart: (op: Operation) => boolean,
  delivered: (op: Operation) => boolean,
) {
  const byId = new Map(operations.map((op) => [op.id, op]));
  const kept = new Set<string>();
  const outside = new Set<string>();
  const keep = (op: Operation) => {
    if (kept.has(op.id)) {
      return;
    }
    kept.add(op.id);
    if (!inPart(op) && op.formula !== scriptOutputs.name) {
      outside.add(op.id);
      return;
    }
    for (const id of op.requires) {
      const required = byId.get(id);
      if (required !== undefined && !delivered(required)) {
        keep(required);
      }
    }
  };
  const listed = operations.filter(inPart);
  for (const op of listed) {
    keep(op);
  }
  // Package work waits for a new update policy without naming it.
  const policy = byId.get(policyId);
  if (policy !== undefined && listed.some((op) => op.formula === packageFormula.name)) {
    keep(policy);
  }
  return {
    operations: operations
      .filter(({ id }) => kept.has(id))
      .map(({ requires, ...op }): Operation => {
        const left = requires.filter((id) => kept.has(id));
        return Object.assign(op, { requires: outside.has(op.id) ? [] : left });
      }),
    outside,
  };
}

function describePartHold(
  reason: HoldReason,
  node: NodeIdentity,
  outside: ReadonlySet<string>,
  described: ReadonlyMap<string, string>,
): string {
  const id = reason.kind === 'requires-held' ? reason.operation : '';
  return outside.has(id)
    ? `it waits for work this stage does not list: ${described.get(id) ?? id}. Apply ${node} first`
    : describeHoldReason(reason);
}

// A held consumer cannot use fresh outputs. Renew one-run proofs together
// only if script work can proceed, then keep the inputs that work requires.
function unusedChecks(changes: readonly Change[], run: readonly RunOperation[]) {
  const extra = new Map(
    changes.flatMap(({ op, recheckOnly }) =>
      op && recheckOnly ? [[op.id, recheckOnly] as const] : [],
    ),
  );
  const renew = run.some((op) => op.formula === 'scripts.step' && !extra.has(op.id));
  // A write that waits for a step comes ahead of it in the run, and is never omitted.
  const required = new Set(run.flatMap((op) => (extra.has(op.id) ? [] : op.requires)));
  const omitted = new Set<string>();
  // Script operations are in dependency order.
  for (const op of run.toReversed()) {
    const kind = extra.get(op.id);
    if (kind && !required.has(op.id) && !(renew && kind === 'proof')) {
      omitted.add(op.id);
      continue;
    }
    for (const id of op.requires) {
      required.add(id);
    }
  }
  return omitted;
}

// The last drift checks to start that a run has no room for beside its other work, which is never
// left out for them.
function checksBeyondOneRun(changes: readonly Change[], run: readonly RunOperation[]): string[] {
  const excess = run.length - maxRunOperations;
  if (excess <= 0) {
    return [];
  }
  const starts = new Set(
    changes.flatMap(({ action, op }) => (op && action === 'monitor' ? [op.id] : [])),
  );
  return run.flatMap(({ id }) => (starts.has(id) ? [id] : [])).slice(-excess);
}

// A change the plan shows and does not apply, when it left out the start of some drift checks.
function checksLeftOut(leftOut: number): Change[] {
  return leftOut === 0
    ? []
    : [
        {
          action: 'update',
          detail: `${leftOut} more item(s) already match; one run carries at most ${maxRunOperations} operations, so plan again after this apply to start checking them`,
          item: 'checks',
          provider: 'files',
        },
      ];
}

type LostThings = {
  /** Each thing, with its formula. */
  readonly things: ReadonlyMap<string, string>;
  /** How many more things the snapshot left out, when every thing it names is lost: some may be. */
  readonly leftOut: number;
};

const unreported: LostThings = { leftOut: 0, things: new Map() };

// The things of the Node's latest drift that the Agent dropped for a formula version it no longer
// holds, each with its formula. The Hub plans from no other drift. The Agent names lost
// things first, so a snapshot cut while it names only lost things may have left more out.
function versionLostThings(database: Database, node: NodeIdentity): LostThings {
  const drift = driftStore(database).get(node);
  const named = drift?.things ?? [];
  const lost = named.filter(
    (each) => each.outcome === 'unchecked' && each.reason === 'formula-version-lost',
  );
  return {
    leftOut: lost.length > 0 && lost.length === named.length ? (drift?.omitted ?? 0) : 0,
    things: new Map(lost.map((each) => [each.thing, each.formula])),
  };
}

// A change the plan shows and does not apply, when the Agent's report may have left out things
// whose formula version it no longer holds: they are planned again by a later plan.
function lostLeftOut(leftOut: number): Change[] {
  return leftOut === 0
    ? []
    : [
        {
          action: 'update',
          detail: `the Agent's report left out ${leftOut} more things that did not hold, some of which may have lost their formula version; plan again after this apply to plan those`,
          item: 'drift',
          provider: 'drift',
        },
      ];
}

// The changes that plan again each of `lost` that `changes` does not already plan. A planner plans
// only what differs from the observed state, so the changes come from planning against nothing
// observed, and each keeps only its own operation: what the check of the operation finds is what
// the formula then does. A requirement on an operation outside the run is dropped, whether the
// Node's state shows it already true or the plan cannot apply it. A lost thing that gets no
// operation, because the configuration no longer declares it or its planner builds none from
// nothing, is a change with no operation, so the plan shows it and does not apply it.
async function againChanges(
  composed: Composed,
  home: string | undefined,
  changes: readonly Change[],
  lost: ReadonlyMap<string, string>,
  observations: Observations,
): Promise<{ changes: Change[]; ids: Set<string> }> {
  const planned = new Set(
    changes.flatMap(({ op }) => (op === undefined ? [] : [op.id, ...otherFileThings(op.id)])),
  );
  const wanted = [...lost.keys()].filter((id) => !planned.has(id));
  if (wanted.length === 0) {
    return { changes: [], ids: new Set() };
  }
  // Replan as if nothing is installed. Keep the scheduler's account and session checks.
  const missing = new Map<string, CaptureOutcome>();
  const jobs = observations.get('jobs');
  if (jobs?.status === 'captured') {
    missing.set('jobs', { ...jobs, data: { ...jobState.parse(jobs.data), rows: [] } });
  }
  const fromNothing = await plan(composed, missing, undefined, home);
  const opOf = (id: string) => fromNothing.find(({ op }) => op?.id === id);
  const inRun = new Set([...planned, ...wanted.filter((id) => opOf(id) !== undefined)]);
  const again = wanted.map((id): Change => {
    const found = opOf(id);
    if (found?.op === undefined) {
      return {
        action: 'update',
        detail:
          'its formula version is no longer held, and no operation could be planned again for it: the configuration no longer declares it, or it cannot be planned from nothing observed',
        item: id,
        provider: lost.get(id) ?? id,
      };
    }
    const { op, provider } = found;
    const change: Change = {
      action: 'update',
      detail: 'planned again: its formula version is no longer held',
      item: id,
      op,
      provider,
      satisfied: op.requires.filter((each) => !inRun.has(each)),
    };
    if (provider === 'jobs' && found.hold) {
      change.hold = found.hold;
    }
    return change;
  });
  return {
    changes: again,
    ids: new Set(again.flatMap(({ op }) => (op === undefined ? [] : [op.id]))),
  };
}

/** The plan without the inputs of its operations, as `node plan` and the plan request give it. */
export function planView(
  { missed: _missed, pairing: _pairing, ...nodePlan }: NodePlan,
  next = cliNext,
): PlanView {
  return {
    ...nodePlan,
    ...(!nodePlan.sudo && nodePlan.held.some((entry) => entry.needsSudo)
      ? { next: sudoCommand(nodePlan, next) }
      : {}),
    run: nodePlan.run.map(
      ({
        again,
        description,
        needsSudo,
        elevation,
        checkAs,
        operation: { inputs: _inputs, ...operation },
        trace,
      }) => ({
        again,
        checkAs,
        description,
        elevation,
        needsSudo,
        operation,
        ...(trace && { trace }),
      }),
    ),
  };
}
