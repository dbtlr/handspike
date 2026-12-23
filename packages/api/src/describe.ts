import { splitHolds } from './requests.js';
import type {
  ApplyRefusal,
  BehindRecord,
  HoldReason,
  NetworkHoldView,
  PlanRefusal,
  PlanView,
  RecipeTrace,
  RecordedOperation,
  RunRecord,
} from './requests.js';
import { mayStillRun } from './run.js';

// The sentences that show a plan, an apply, and a run to a person. The Hub's `node plan` and
// `node apply` and the CLI's `plan` and `apply` print the same values the same way, so
// these read only the values the requests answer.

/** The sentence that says why the Hub makes no plan for `node`. */
export function describePlanRefusal(refusal: PlanRefusal, node: string): string {
  switch (refusal.kind) {
    case 'not-declared': {
      return `The Fleet configuration does not declare ${node}, so the Hub makes no plan for it: ${refusal.detail}`;
    }
    case 'never-reported': {
      return `${node} has not reported since it was paired, so the Hub does not know its state and makes no plan for it.`;
    }
    case 'no-home': {
      return `${node} has reported no home folder, so the Hub cannot compare its state with its configuration and makes no plan for it.`;
    }
    case 'platform-mismatch': {
      const platform = refusal.reported === undefined ? 'no platform' : refusal.reported;
      return `${node} reports ${platform}, declares ${refusal.declared}: the Hub makes no plan for a Node that is not the machine its configuration describes.`;
    }
    case 'state-incomplete': {
      return `${node}'s current log has not yet reported ${refusal.missing.join(', ')}, so the Hub makes no plan for it until its Agent has reported every capture source.`;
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

const packageUpdate = 'packages:update:';
const miseOverride = 'packages:mise:override:';
const miseElsewhere = 'packages:mise:elsewhere:';
const aptHold = 'packages:apt:hold:';
const aptRemoves = 'packages:apt:removes:';

/** The clause for a hold the package lane names, with the operator's next step; else undefined. */
function describePackageHold(hold: string): string | undefined {
  if (hold.startsWith(packageUpdate)) {
    return `${hold.slice(packageUpdate.length)}.`;
  }
  if (hold === 'packages:brew:write-access') {
    return 'Homebrew is not writable. Ask the operator to grant write access or change ownership.';
  }
  if (hold === 'packages:mise:write-access') {
    return "mise's folders are not writable. Ask the operator to grant the managed account write access to ~/.local/share/mise, ~/.local/state/mise, ~/.config/mise and ~/.config/mise/conf.d.";
  }
  if (hold.startsWith(miseOverride)) {
    const file = hold.slice(miseOverride.length);
    return `${file} asks for this tool, so Handspike leaves it alone. Remove the tool from ${file}, then plan again.`;
  }
  if (hold.startsWith(miseElsewhere)) {
    const path = hold.slice(miseElsewhere.length);
    return `mise is installed at ${path}, outside the folders Handspike uses, and Handspike never installs a second copy. Move it to ~/.local/bin, or replace the setup step under setup.mise in packages.yaml, then plan again.`;
  }
  if (hold === 'an Agent that reports mise') {
    return 'the Agent does not report mise yet. Plan again once the Agent runs a version that manages mise.';
  }
  if (hold === 'packages:apt:not-present') {
    return 'apt is not present on this Node. Handspike uses apt-get, apt-mark, apt-cache and dpkg-query from /usr/bin and never installs apt. Remove the apt items from the scopes this Node selects.';
  }
  if (hold === 'packages:apt:interrupted') {
    return 'dpkg reports that an earlier run was interrupted, so Handspike holds every apt change. Run sudo dpkg --configure -a on the Node, then plan again.';
  }
  if (hold.startsWith(aptHold)) {
    const name = hold.slice(aptHold.length);
    return `${name} is held by apt-mark hold, and Handspike never changes a hold. Run sudo apt-mark unhold ${name} to release it, then plan again.`;
  }
  if (hold.startsWith(aptRemoves)) {
    const others = hold.slice(aptRemoves.length).split(',').join(', ');
    return `removing this package would also remove ${others}, which depend on it. Declare those absent too, or withdraw the absence, then plan again.`;
  }
  if (hold === 'packages:apt:removal-refused') {
    return 'apt refuses to remove this package on its own, as for one the system needs. Withdraw the absence, or remove the package by hand, then plan again.';
  }
  if (hold === 'an Agent that reports apt') {
    return 'the Agent does not report apt yet. Plan again once the Agent runs a version that manages apt.';
  }
  if (hold === 'a current package capture') {
    return 'the Agent has not captured its packages as the folder now declares them. Plan again after its next check-in.';
  }
  if (hold === 'a current inventory') {
    return "the Hub has no current inventory of the Node. Plan again after the Agent's next inspection.";
  }
  return undefined;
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
      if (reason.rollout) {
        const { procedure, stage, unknownParts } = reason.rollout;
        const named = `stage ${stage} of procedure ${procedure}`;
        return unknownParts === true
          ? `${named} has not released all it lists yet, so the Hub cannot tell whether a use it lists placed this, and holds every withdrawal on the stage’s Nodes. Review it on the Hub with handspike-hub procedure plan ${procedure}`
          : `it waits for ${named} to release it. Review it on the Hub with handspike-hub procedure plan ${procedure}`;
      }
      if (reason.sudoPermission) {
        return reason.operation;
      }
      if (reason.jobApproval) {
        return 'Recurring commands as another account need explicit approval. Review the plan with --sudo --approve-jobs, then pipe the password to apply with --approve-jobs --digest <digest> --sudo-stdin --yes.';
      }
      for (const prefix of ['jobs:', 'blocked:']) {
        if (reason.operation.startsWith(prefix)) {
          return reason.operation.slice(prefix.length);
        }
      }
      const packageHold = describePackageHold(reason.operation);
      if (packageHold !== undefined) {
        return packageHold;
      }
      if (reason.fact !== undefined) {
        return `the inventory has no reliable answer for ${reason.fact}`;
      }
      return `it requires ${reason.operation}, which is held`;
    }
    default: {
      return reason satisfies never;
    }
  }
}

/** The sentence that says the Node is behind, why, and since when. */
export const describeBehind = (record: BehindRecord): string =>
  `${record.node} is behind (${record.reason}) since ${record.since}: ${record.detail}`;

/**
 * What an apply that pushed nothing says when it holds all that is left for `node`. When that waits
 * only for stages of procedures, it names them, and says apart whether the Node is behind.
 */
export function describeAllHeld(
  held: Parameters<typeof splitHolds>[0],
  node: string,
  behind: BehindRecord | null,
): string {
  if (splitHolds(held).owed.length > 0) {
    return `Nothing was pushed: every operation is held back. ${node} is behind until they can be sent.`;
  }
  const stages = new Set(
    held.flatMap(({ reason }) =>
      reason.kind === 'requires-held' && reason.rollout !== undefined ? [reason.operation] : [],
    ),
  );
  const waits = `Nothing was pushed: what is left for ${node} waits for ${[...stages].join(' and ')}.`;
  return behind === null ? waits : `${waits} ${describeBehind(behind)}`;
}

/** The sentences that name the network hold of a Node and what clears it. */
export const describeNetworkHold = ({
  detail,
  operation,
}: Pick<NetworkHoldView, 'detail' | 'operation'>): string =>
  `Network hold for ${operation}. ${detail}`;

const scopes = (list: readonly string[]) => list.join(' and ');

const placedBy = (uses: readonly RecipeTrace['uses'][number][]) =>
  uses
    .map(
      (use) =>
        `${use.at} in ${scopes(use.scopes)} (recipe ${use.recipe} from ${scopes(use.recipeScopes)})`,
    )
    .join(' › ');

/** The lines under an operation that say which uses placed its step and why it waits. */
function traceLines(trace: RecipeTrace | undefined): string[] {
  if (trace === undefined) {
    return [];
  }
  return [
    `    placed by ${placedBy(trace.uses)}, at ${trace.at}`,
    ...(trace.also ?? []).map(
      (other) => `    also placed by ${placedBy(other.uses)}, at ${other.at}`,
    ),
    ...(trace.declaredIn?.length
      ? [`    also declared in packages.yaml in ${scopes(trace.declaredIn)}`]
      : []),
    ...trace.requires.map(
      ({ kind, step, through }) =>
        `    waits for ${kind === undefined ? '' : `${kind} `}${step} through ${through.join(' › ')}`,
    ),
  ];
}

const row = (each: PlanView['changes'][number]): string =>
  `  ${each.action} ${each.provider} ${each.item}: ${each.detail}`;

// A Node that only lacks drift checks matches its configuration, and its plan must not read as work.
function heading(node: string, changes: number, checks: number): string {
  if (changes === 0) {
    return checks === 0
      ? `${node} matches its configuration; there is nothing to do.`
      : `${node} matches its configuration. An apply only starts checking ${String(checks)} item(s) for drift, and changes none of them.`;
  }
  const also = checks === 0 ? '' : ` It also starts checking ${String(checks)} item(s) for drift.`;
  return `${node}: ${String(changes)} change(s) to apply.${also}`;
}

/**
 * The plan as lines for a person: the changes that have an operation, the items it reports and
 * does not apply, such as an unmanaged item, the operations to send, and what is held. Every
 * command that shows a plan prints it, so it says what the plan holds, not what will happen.
 */
export function describePlan(plan: PlanView): string[] {
  // Each row the plan cannot apply is also one of its changes: take each out once, so a change
  // with an operation that reads the same as one without stays among those to apply.
  const notApplied = plan.cannotApply.map(row);
  const applied = plan.changes.map(row).filter((line) => {
    const found = notApplied.indexOf(line);
    if (found === -1) {
      return true;
    }
    notApplied.splice(found, 1);
    return false;
  });
  const checks = plan.changes.filter(({ action }) => action === 'monitor').length;
  const lines = [heading(plan.node, applied.length - checks, checks), ...applied];
  if (plan.recovery) {
    if (applied.length === 0) {
      lines[0] = 'No operations are planned. Releasing the hold still requires a reviewed digest.';
    }
    lines.unshift(describeNetworkHold(plan.recovery));
  }
  if (plan.cannotApply.length > 0) {
    lines.push(
      `Reported, not applied (${String(plan.cannotApply.length)}):`,
      ...plan.cannotApply.map(row),
    );
  }
  if (plan.run.length > 0) {
    lines.push(
      `Operations to send (${String(plan.run.length)}):`,
      ...plan.run.flatMap(({ again, description, operation, needsSudo, trace }) => [
        `  ${description}${needsSudo ? ` (needs sudo, ${needsSudo})` : ''}${operation.attended ? ' (attended)' : ''}${
          again === undefined ? '' : ' (planned again: its formula version is no longer held)'
        }`,
        ...traceLines(trace),
      ]),
    );
  }
  if (plan.fullPasswordlessSudo) {
    lines.push('This Node has full passwordless sudo: work that needs root waits for no password.');
  }
  if (plan.held.length > 0) {
    lines.push(
      `Held, not sent (${String(plan.held.length)}):`,
      ...plan.held.flatMap(({ description, reason, needsSudo, trace }) => [
        `  ${description}: ${needsSudo ? `needs sudo (${needsSudo}) ` : ''}${needsSudo && reason.kind === 'attended' ? '' : describeHoldReason(reason)}`,
        ...traceLines(trace),
      ]),
    );
  }
  if (plan.next) {
    lines.push(`Pipe the password to ${plan.next}`);
  }
  return lines;
}

/**
 * How an apply that did not get through leaves `node`: behind, so the Hub finishes it, with `then`
 * saying when, or not behind, as after an apply that only starts drift checks, which nothing finishes.
 */
const leaves = (node: string, behind: boolean, then = ''): string =>
  behind
    ? `${node} is behind${then}.`
    : `${node} is not behind, so nothing follows by itself. Plan and apply again.`;

/**
 * The sentence that says why the apply pushed nothing to `node`, and whether that left it `behind`.
 * `hubVersion`, the Hub's own version, lets it name both versions when the Agent is not at the Hub's.
 */
export function describeApplyRefusal(
  refusal: ApplyRefusal,
  node: string,
  behind: boolean,
  hubVersion?: string,
): string {
  switch (refusal.kind) {
    case 'not-paired': {
      return `${node} is not paired with the Hub, or its pairing was revoked, so the Hub cannot reach its Agent.`;
    }
    case 'not-at-hub-version': {
      const agent = refusal.agentVersion ?? 'no version';
      const hub = hubVersion === undefined ? 'the Hub’s' : `the Hub’s ${hubVersion}`;
      // An Agent at the Hub's version is refused only while a step is under way, which `update`
      // names, so the versions are said to differ only without one.
      const differs = refusal.update === undefined ? `, not ${hub}` : '';
      const update = refusal.update === undefined ? '' : ` ${refusal.update}`;
      return `The Agent of ${node} reports ${agent}${differs}; the Hub pushes it no run until it has brought it to its version.${update} ${leaves(node, behind)}`;
    }
    case 'unanswered-run': {
      return `A run for ${node} is already pending or working (${refusal.run}): its push got no answer. ${leaves(node, behind, ', and the change follows once the run is settled')}`;
    }
    case 'malformed': {
      return `The Hub cannot push this plan to ${node}: ${refusal.detail}`;
    }
    case 'push-under-way': {
      return `Another push to ${node} is under way, so the Hub pushed nothing; apply again once it has ended.`;
    }
    case 'run-in-progress': {
      return refusal.carriedBy === 'hub'
        ? `A run the Hub carries out itself for ${node} has not ended (${refusal.run}); node adopt ends it. ${leaves(node, behind)}`
        : `A run for ${node} is already pending or working (${refusal.run}). ${leaves(node, behind, ', and the change follows once it has ended')}`;
    }
    case 'state-moved': {
      return `The state of ${node} changed since the plan was made; apply again to plan from its new state.`;
    }
    case 'agent-refused': {
      return `The Agent of ${node} did not accept run ${refusal.run}: ${refusal.refusal}; none of it ran. ${leaves(node, behind)}`;
    }
    case 'no-answer': {
      return refusal.outcome === 'withdrawn'
        ? `The push of run ${refusal.run} to ${node} got no answer and was withdrawn; none of it ran. ${leaves(node, behind)}`
        : `The push of run ${refusal.run} to ${node} got no answer, so the Hub cannot tell whether it arrived; it withdraws the run before it pushes again. ${leaves(node, behind)}`;
    }
    default: {
      return refusal satisfies never;
    }
  }
}

/**
 * The message of an apply that pushed nothing: why, and, when the Node is behind and the reason
 * does not already say so, the behind record.
 */
export function describeNotPushed(
  refusal: ApplyRefusal,
  node: string,
  behind: BehindRecord | null,
  hubVersion?: string,
): string {
  const message = describeApplyRefusal(refusal, node, behind !== null, hubVersion);
  return behind !== null && !message.includes(' is behind')
    ? `${message}\n${describeBehind(behind)}`
    : message;
}

const marks = { completed: '✓ completed', failed: '✗ failed', skipped: '– skipped' } as const;

/** The line that shows an operation's new status, with the description the plan gave it. */
export function describeOperationChange(
  operation: RecordedOperation,
  descriptions: ReadonlyMap<string, string>,
): string {
  const what = descriptions.get(operation.id) ?? operation.id;
  switch (operation.status) {
    case 'working': {
      return `→ working ${what}`;
    }
    case 'completed':
    case 'failed':
    case 'skipped': {
      const detail = operation.detail === undefined ? '' : `: ${operation.detail}`;
      return `${marks[operation.status]} ${what}${detail}`;
    }
    default: {
      return `${operation.status} ${what}`;
    }
  }
}

/**
 * How a run that ended reads: `lines` to print, and the failure to end with, if any. `not-completed`
 * is a run that was lost or has an operation that failed or was skipped; `held` is a run that
 * completed while the plan held operations back, so the Node is still behind.
 */
export type RunEnding = {
  readonly lines: readonly string[];
  readonly failure?: { readonly kind: 'not-completed' | 'held'; readonly message: string };
};

/**
 * How `record`, a run of `node` that ended, reads, when the plan held `held` operations back and left
 * `staged` more to a stage of a procedure, which leaves the Node no less up to date. `behind` is the
 * Node's behind record once the run was pushed, which a run that only starts drift checks leaves out.
 */
export function describeRunEnding(
  record: RunRecord,
  node: string,
  behind: BehindRecord | null,
  held: number,
  staged = 0,
): RunEnding {
  const count = (status: RecordedOperation['status']) =>
    record.operations.filter((operation) => operation.status === status).length;
  const [completed, failed, skipped] = [count('completed'), count('failed'), count('skipped')];
  const lines = [
    `Run ${record.run} ended: ${String(completed)} completed, ${String(failed)} failed, ${String(skipped)} skipped.`,
  ];
  if (held > 0) {
    lines.push(`${String(held)} operation(s) were held back and not sent.`);
  }
  if (staged > 0) {
    lines.push(`${String(staged)} operation(s) wait for a stage of a procedure.`);
  }
  const unknown = record.operations.filter(mayStillRun).map(({ id }) => id);
  if (unknown.length > 0) {
    lines.push(
      `The outcome of ${unknown.join(', ')} is unknown, so the Hub sends no more by itself. Check ${node}, then apply again.`,
    );
  }
  if (record.outcome === 'lost') {
    // The operations the loss decided carry its reason, and took their status when the run ended.
    const lost = record.operations.find(
      (operation) => operation.statusAt === record.endedAt && operation.detail !== undefined,
    );
    return {
      failure: {
        kind: 'not-completed',
        message: `Run ${record.run} was lost; ${leaves(node, behind !== null)}${lost?.detail === undefined ? '' : ` ${lost.detail}`}`,
      },
      lines,
    };
  }
  if (record.operations.some((op) => op.network && op.status === 'failed')) {
    const message = `A network operation failed on ${node}. Check node activity. If held, repair or revert the change, run handspike-hub node verify-network ${node} and approve a fresh plan with --digest.`;
    return { failure: { kind: 'not-completed', message }, lines };
  }
  if (failed > 0 || skipped > 0) {
    if (unknown.length === 0) {
      const next = record.operations.some((op) => op.attended && op.status !== 'completed')
        ? 'Attended operations need another operator apply. A later report can resume routine work.'
        : 'A Hub serving with its Fleet configuration checkout pushes these again at a later report; without one, apply again.';
      lines.push(behind === null ? leaves(node, false) : `${leaves(node, true)} ${next}`);
    }
    return {
      failure: {
        kind: 'not-completed',
        message: `${String(failed)} operation(s) failed and ${String(skipped)} were skipped on ${node}.`,
      },
      lines,
    };
  }
  if (held > 0) {
    // Every pushed operation completed, but the Node is still behind by what was held.
    return {
      failure: {
        kind: 'held',
        message: `${node} is behind: ${String(held)} operation(s) were held back and not sent.`,
      },
      lines,
    };
  }
  return { lines };
}
