import type { NodeIdentity } from '@handspike/api/identity.js';
import {
  captureScopeSchema,
  checkInIntervalSchema,
  maxCheckInIntervalSeconds,
  minCheckInIntervalSeconds,
  namedCaptureScope,
} from '@handspike/api/report.js';
import type { NamedCaptureScope } from '@handspike/api/report.js';
import { procedureSudo } from '@handspike/engine/fleet/procedures.js';
import { passwordlessSudoSchema, permissionKey } from '@handspike/engine/inventory/permissions.js';
import type { SudoCommand } from '@handspike/engine/inventory/permissions.js';
import { needsFactsSchema } from '@handspike/engine/inventory/schema.js';
import type { Composed } from '@handspike/engine/layers/compose.js';
import { captureScope } from '@handspike/engine/layers/root.js';

import { composeNode } from './fleet-node.js';

// What the Hub names in its answer to a report from the Fleet configuration: the capture
// scope and the check-in interval it declares for the Node, both read from the Hub's checkout of it
// in one composition of the Node.

/** What the Hub names for a Node from the Fleet configuration, beside the rest of its answer. */
export type FleetAnswer = {
  readonly captureScope?: NamedCaptureScope;
  /** The seconds the Node's file sets, or `null` when it sets none. */
  readonly checkInInterval?: number | null;
};

/**
 * Why the Hub names less than it could, by what it leaves out: `configuration` when it read no
 * configuration for the Node, so it names neither, or the one value it leaves out.
 */
export type Omission = (typeof omissions)[number];

const omissions = [
  'configuration',
  'captureScope',
  'checkInInterval',
  'needsFacts',
  'passwordlessSudo',
  'procedureSudo',
] as const;

/** One Node's answer from the Fleet configuration, with the reason for each thing it leaves out. */
export type NodeFleetAnswer = FleetAnswer & {
  readonly reasons: Readonly<Partial<Record<Omission, string>>>;
};

// The distinct commands to ask sudo about, or why there are too many.
const sudoChecks = (commands: readonly SudoCommand[]) => {
  const distinct = new Map(commands.map((call) => [permissionKey(call), call]));
  return passwordlessSudoSchema
    .optional()
    .safeParse(distinct.size === 0 ? undefined : [...distinct.values()]);
};

/**
 * Composes the configuration of the Node named `node`, the entry of that name under `fleet/hosts`
 * in the checkout at `checkout`, and gives what the answer to its report names from it:
 *
 * - its capture scope, with the files in one fixed order, so one configuration always gives one
 *   scope, or none, with the reason, when the scope passes the bounds of `captureScopeSchema`. It
 *   also asks for the sudo rules that the steps of the procedures selecting the Node need. It
 *   is named with the fixed workspace root older Agents require (`namedCaptureScope`);
 * - its check-in interval: the number its file sets, `null` when the file leaves it out or sets it
 *   empty, or none, with the reason, when the file sets a number `checkInIntervalSchema` refuses.
 *
 * It reads and checks the whole Fleet configuration first, so a file it cannot read, another
 * Node's included, gives no Node either; so does a checkout that does not declare the
 * Node. Never throws.
 */
export async function nodeFleetAnswer(node: string, checkout: string): Promise<NodeFleetAnswer> {
  let composed: Composed;
  let procedures: Awaited<ReturnType<typeof procedureSudo>>;
  try {
    composed = await composeNode(checkout, node);
    procedures = await procedureSudo(checkout, composed.host);
  } catch (error) {
    return { reasons: { configuration: error instanceof Error ? error.message : String(error) } };
  }
  return answerOf(composed, procedures);
}

/** The same answer from a composition already at hand, with what `procedureSudo` gives for the Node. */
export function answerOf(
  composed: Composed,
  procedures: Awaited<ReturnType<typeof procedureSudo>>,
): NodeFleetAnswer {
  // Valid lists on individual steps can exceed the bound once composed. Withdraw
  // those extra checks without keeping stale file and key locations on the Agent.
  const { needsFacts, passwordlessSudo: own = [], ...declared } = captureScope(composed);
  // The steps of a procedure need the Node's sudo rules known before its plan. They never push out
  // the checks that the Node's own configuration waits for.
  const both = sudoChecks([...own, ...procedures.commands]);
  const commands = both.success ? both : sudoChecks(own);
  const checks = needsFactsSchema.safeParse(needsFacts ?? []);
  const scope = captureScopeSchema.safeParse({
    ...declared,
    ...(procedures.elevated ? { fullPasswordlessSudo: true } : {}),
    ...(commands.success && commands.data ? { passwordlessSudo: commands.data } : {}),
    ...(checks.success && checks.data.length ? { needsFacts: checks.data } : {}),
    files: [...(declared.files ?? [])].toSorted(),
  });
  const interval = intervalOf(composed.host.checkInInterval);
  return {
    ...(scope.success ? { captureScope: namedCaptureScope(scope.data) } : {}),
    ...('reason' in interval ? {} : interval),
    reasons: {
      ...(scope.success
        ? {}
        : {
            captureScope: `its capture scope passes the bounds of an answer: ${scope.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ')}`,
          }),
      ...(commands.success
        ? {}
        : { passwordlessSudo: commands.error.issues.map((issue) => issue.message).join(', ') }),
      ...(both.success || !commands.success
        ? {}
        : { procedureSudo: both.error.issues.map((issue) => issue.message).join(', ') }),
      ...(checks.success
        ? {}
        : { needsFacts: checks.error.issues.map((issue) => issue.message).join(', ') }),
      ...('reason' in interval ? { checkInInterval: interval.reason } : {}),
    },
  };
}

// The check-in interval a Node's file sets, as an answer names it, or why it names none.
function intervalOf(
  set: number | null | undefined,
): { readonly checkInInterval: number | null } | { readonly reason: string } {
  if (set === undefined || set === null) {
    return { checkInInterval: null };
  }
  const interval = checkInIntervalSchema.safeParse(set);
  return interval.success
    ? { checkInInterval: interval.data }
    : {
        reason: `its file sets checkInInterval to ${set}, which is not a whole number of seconds from ${minCheckInIntervalSeconds} to ${maxCheckInIntervalSeconds}`,
      };
}

/** How long the Hub gives the lookup of one Node's answer before it names neither, in milliseconds. */
export const fleetAnswerBoundMs = 5000;

// What the Hub tells the operator, for each thing it leaves out, before the reason.
const omissionNotice: Record<Omission, (node: string) => string> = {
  captureScope: (node) =>
    `The Hub names no capture scope for ${node}, so it captures as it was last told`,
  checkInInterval: (node) =>
    `The Hub names no check-in interval for ${node}, so it checks in as it was last told`,
  configuration: (node) =>
    `The Hub names no capture scope or check-in interval for ${node}, so it captures and checks in as it was last told`,
  needsFacts: (node) =>
    `The combined inventory checks for ${node} exceed the limit. Only built-in checks will run`,
  passwordlessSudo: (node) =>
    `The combined sudo checks for ${node} exceed the limit. No sudo checks will run`,
  procedureSudo: (node) =>
    `The sudo checks of the procedures that select ${node} exceed the limit. Only those of its own configuration will run`,
};

/**
 * What the Hub leaves out of its answers to a Node, each with the reason, as it tells the operator.
 * `node` is how the text names it, such as `Node node-a`.
 */
export const describeOmissions = (
  node: string,
  reasons: NodeFleetAnswer['reasons'],
): { readonly omission: Omission; readonly reason: string; readonly text: string }[] =>
  omissions.flatMap((omission) => {
    const reason = reasons[omission];
    return reason === undefined
      ? []
      : [{ omission, reason, text: `${omissionNotice[omission](node)}: ${reason}` }];
  });

/**
 * What the Hub names for each Node from the checkout at `checkout`, as the report route asks for
 * it. Says why it leaves something out through `warn`, once for each reason a Node has for each
 * thing: a reason that has not changed since the last one said is not said again, so a steady state
 * does not warn on every report. A Node that gets the thing again is said afresh the next time it
 * gets none. The capture scope also asks for full passwordless sudo while `hasOpenRootWork` says the
 * Node has work that needs it. A lookup that takes longer than `boundMs`, as when a file in the checkout never
 * finishes reading, is given up as naming neither, with a reason that names the bound.
 */
export function fleetAnswerSource({
  boundMs = fleetAnswerBoundMs,
  checkout,
  hasOpenRootWork = () => false,
  lookup = nodeFleetAnswer,
  warn,
}: {
  readonly boundMs?: number;
  readonly checkout: string;
  /** Whether a Node has work that needs root beyond what the checkout declares for it. */
  readonly hasOpenRootWork?: (node: NodeIdentity) => boolean;
  readonly lookup?: (node: string, checkout: string) => Promise<NodeFleetAnswer>;
  readonly warn: (message: string) => void;
}): (node: NodeIdentity) => Promise<FleetAnswer> {
  // The reason last said for each Node and each thing it left out.
  const said = new Map<string, Map<Omission, string>>();
  return async (node) => {
    const { reasons, ...answer } = await withinBound(lookup(node, checkout), boundMs);
    const saidOfNode = said.get(node) ?? new Map<Omission, string>();
    said.set(node, saidOfNode);
    for (const omission of omissions) {
      if (reasons[omission] === undefined) {
        saidOfNode.delete(omission);
      }
    }
    for (const { omission, reason, text } of describeOmissions(`Node ${node}`, reasons)) {
      if (saidOfNode.get(omission) !== reason) {
        saidOfNode.set(omission, reason);
        warn(text);
      }
    }
    const { captureScope: scope } = answer;
    return scope && !scope.fullPasswordlessSudo && hasOpenRootWork(node)
      ? { ...answer, captureScope: { ...scope, fullPasswordlessSudo: true } }
      : answer;
  };
}

// `lookup`'s answer, or neither, naming the bound, when it has not come within `boundMs`. The bound
// ends the wait, not the read: a read that never ends, such as of a named pipe, stays open, and
// enough of them hold every read of the Hub's until it restarts.
async function withinBound(
  lookup: Promise<NodeFleetAnswer>,
  boundMs: number,
): Promise<NodeFleetAnswer> {
  const late = Promise.withResolvers<NodeFleetAnswer>();
  const timer = setTimeout(() => {
    late.resolve({
      reasons: { configuration: `reading the Fleet configuration took longer than ${boundMs} ms` },
    });
  }, boundMs);
  try {
    return await Promise.race([lookup, late.promise]);
  } finally {
    clearTimeout(timer);
  }
}
