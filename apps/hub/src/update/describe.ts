import type { NodeIdentity } from '@handspike/api/identity.js';

import type { NodeUpdate, UpdateState } from '../database/updates.js';

// The sentence that says where a Node stands in being brought to the Hub's version, for
// a Node behind with `not-at-hub-version`: the step, the version it waits for, and the failures.

const failures = (update: NodeUpdate): string => {
  const each = [
    update.step1Failure === undefined
      ? undefined
      : `step 1, the update call: ${update.step1Failure}`,
    update.step2Failure === undefined
      ? undefined
      : `step 2, the reinstall over SSH: ${update.step2Failure}`,
  ].filter((one) => one !== undefined);
  return each.join('; ');
};

/**
 * What an operator does about an Agent that accepted an update and has not reported since. The Hub
 * cannot tell a build that does not start from a machine that went to sleep, so this names both.
 */
export const notBackAdvice = (node: NodeIdentity): string =>
  `If the machine is asleep, off or has no route to the Hub, this clears once the new build reports. Otherwise the new build may not start. On the machine, put a working Agent in place of its binary, keep the Agent's state folder, and restart the Agent's service. Once the Hub has a build that starts, run handspike-hub node update ${node}.`;

const sentence = (text: string): string => (/[.!?]$/u.test(text) ? text : `${text}.`);

/**
 * One or two sentences on where `update` stands, or `undefined` when it says nothing the operator
 * needs: no record, a record of another version than `hubVersion`, or a Node already brought to it.
 */
export function describeUpdate(
  update: NodeUpdate | undefined,
  hubVersion: string,
): string | undefined {
  if (update === undefined || update.version !== hubVersion) {
    return undefined;
  }
  const failed = failures(update);
  switch (update.state) {
    case 'step-1': {
      return `The Hub is bringing it to ${hubVersion}: step 1, the update call, is under way.`;
    }
    case 'step-2': {
      return `The Hub is bringing it to ${hubVersion}: step 2, the reinstall over SSH, is under way, after ${sentence(failed)}`;
    }
    case 'operator': {
      const { node, notBack, step2Failure } = update;
      const recover = (through: string): string =>
        notBack === undefined
          ? `Recover the Node through ${through}, then run handspike-hub node update ${node}.`
          : notBackAdvice(node);
      // Step 2 left no failure only when it did not run: the Hub holds no SSH route.
      return step2Failure === undefined
        ? `The steps to bring it to ${hubVersion} stopped: ${sentence(failed)} The Hub holds no SSH route to the machine, so it cannot reinstall the Agent. ${recover('its console')}`
        : `Both steps to bring it to ${hubVersion} failed, ${sentence(failed)} ${recover('SSH or its console')}`;
    }
    case 'offline': {
      return update.step2Failure === undefined
        ? `The Agent is offline, and the Hub holds no SSH route to the machine. The Hub will retry the update to ${hubVersion} when its Agent connection opens and on its schedule: ${sentence(failed)}`
        : `The Agent is offline. The Hub will retry the update to ${hubVersion} on its schedule: ${sentence(failed)}`;
    }
    case 'current': {
      return undefined;
    }
    default: {
      return update.state satisfies never;
    }
  }
}

/** Where the update of a Node stands, as `node list` and the CLI's `state` show it. */
export type UpdateStanding = { readonly state: UpdateState; readonly detail: string };

/** Where `update` stands, or `undefined` when the Node has no record or was brought to its version. */
export function updateStanding(update: NodeUpdate | undefined): UpdateStanding | undefined {
  if (update === undefined) {
    return undefined;
  }
  const detail = describeUpdate(update, update.version);
  return detail === undefined ? undefined : { detail, state: update.state };
}

/**
 * The detail of a Node behind with `not-at-hub-version`: the Agent's reported version, then
 * `update`, where the steps stand. An Agent at the Hub's version is refused a push only while a
 * step is under way, which `update` then names, so the version is said to differ only without one.
 */
export function notAtVersionDetail(
  agentVersion: string | undefined,
  update: string | undefined,
): string {
  const agent = agentVersion ?? 'none';
  return update === undefined
    ? `The Agent reports version ${agent}, not the Hub's.`
    : `The Agent reports version ${agent}. ${update}`;
}
