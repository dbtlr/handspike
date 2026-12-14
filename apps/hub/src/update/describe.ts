import type { NodeUpdate } from '../database/updates.js';

// The sentence that says where a Node stands in being brought to the Hub's version (ADR-0040), for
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
      // Step 2 left no failure only when it did not run: the Hub holds no SSH route (ADR-0054).
      return update.step2Failure === undefined
        ? `The steps to bring it to ${hubVersion} stopped: ${sentence(failed)} The Hub holds no SSH route to the machine, so it cannot reinstall the Agent. Recover the Node through its console, then run handspike-hub node update ${update.node}.`
        : `Both steps to bring it to ${hubVersion} failed, ${sentence(failed)} Recover the Node through SSH or its console, then run handspike-hub node update ${update.node}.`;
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
