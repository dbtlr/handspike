import type { Attempt } from '@handspike/api/changes.js';
import { authority } from '@handspike/api/inventory.js';
import type { Item, RunStep } from '@handspike/api/tasks.js';
import { z } from 'zod';

const text = z.string();
/** What the Hub needs to continue an entry that is still owed. It never appears in history. */
export const work = z.strictObject({
  /**
   * With exact review, what an apply that was sent is bound to. The revision follows the managed
   * records that this apply saved itself.
   */
  approval: z.strictObject({ authority, revision: text }).optional(),
  /** How often the result of a whole command was lost. It limits an apply. */
  losses: z.number().int(),
  /** The items whose result was lost once, with the action that was sent for each. */
  lost: z.record(text, text),
  /** The revision that a lost apply was sent with, until a plan of another revision replaced it. */
  lostRevision: text.optional(),
  /** Requests run in this order on a Node, whatever the clock said when they were made. */
  order: z.number().int(),
  /** The definition of the schedule that asked for this. It must still stand when a task starts. */
  schedule: text.nullable(),
  /** The action that was sent and has no recorded result. */
  sent: z.strictObject({ authority, id: z.uuid(), keys: z.array(text), revision: text }).nullable(),
  /** The uncertain steps whose items the latest plan shows with nothing left to do. */
  unneeded: z.array(text).optional(),
  /** Set when the entry only waits for the result of an action already sent. */
  withdrawn: text.nullable(),
});
export type Work = z.infer<typeof work>;
export type Sent = NonNullable<Work['sent']>;

/**
 * How far an entry got: it `ended`, its Node went `away`, or it is `blocked` until the workspace
 * is repaired.
 */
export type Progress = 'away' | 'blocked' | 'ended';

export const reasons = {
  absent: 'The Node was not connected.',
  active: 'In progress.',
  broken: 'The workspace or its recipe is invalid. Repair it.',
  checked: 'Checked after an interruption. The result of the action itself was lost.',
  dropped: 'The connection was lost. The work continues when the Node returns.',
  edited: 'The result was lost, and the workspace has changed since. Check the Node.',
  inFlight: 'No verified reply yet.',
  lost: 'The result was lost and could not be established. Check the Node.',
  privileged:
    'A privileged change runs only as it was reviewed. Plan again while the Node is connected.',
  queued: 'Waiting for its turn.',
  review: 'What is left differs from what was approved. Plan again.',
  undefined: 'Restore the missing Node definition.',
  unreviewed: 'This recipe changes only what was reviewed. Plan again while the Node is connected.',
  withdrawn: 'Waiting for the result of the action already sent.',
} as const;
export const newWork = (order: number, schedule: string | null = null): Work => ({
  losses: 0,
  lost: {},
  order,
  schedule,
  sent: null,
  withdrawn: null,
});

type Outcome = 'verified' | 'unchanged' | 'partial' | 'failed' | 'uncertain';
/** A planned item as history shows it before anything ran. */
export function unattempted({ state: _state, ...item }: Item): RunStep {
  return { ...item, outcome: 'unattempted' };
}

/** The outcome that the actions of an entry add up to. */
export function outcomeOf(steps: RunStep[]): Outcome {
  const acted = steps.filter((s) => s.action !== null).map((s) => s.outcome);
  if (acted.includes('uncertain')) {
    return 'uncertain';
  }
  if (!acted.length) {
    return 'unchanged';
  }
  if (acted.every((o) => o === 'verified')) {
    return 'verified';
  }
  return acted.includes('verified') ? 'partial' : 'failed';
}

/** Work that ends early keeps the outcome of what it already did. */
export function sumUp<O extends string>(steps: RunStep[], otherwise: O): O | Outcome {
  const acted = steps.some((s) => s.action !== null && s.outcome !== 'unattempted');
  return acted ? outcomeOf(steps) : otherwise;
}

/** The part of a run or an attempt that these rules change. */
type Entry<O extends string> = {
  finishedAt: string | null;
  outcome: O;
  reason?: string | undefined;
  steps: RunStep[];
};
const brief = (long: string) => long.slice(0, 512);
const unknown = (step: RunStep, reason: string = reasons.lost) => {
  step.outcome = 'uncertain';
  step.reasonForOutcome = brief(reason);
};

/** End an entry. An action whose result nobody knows makes any other outcome uncertain. */
export function close<O extends string>(
  { entry, work: owed }: { entry: Entry<O>; work: Work },
  at: string,
  outcome: O | Outcome,
  reason?: string,
) {
  for (const step of entry.steps) {
    if (Object.hasOwn(owed.lost, step.key)) {
      unknown(step);
    }
  }
  const unsure = entry.steps.some((s) => s.action !== null && s.outcome === 'uncertain');
  Object.assign(entry, { finishedAt: at, outcome: unsure ? 'uncertain' : outcome });
  if (reason) {
    entry.reason = brief(reason);
  } else {
    delete entry.reason;
  }
}

/** Stop an owed entry. It stays owed only to collect the result of an action already sent. */
export function withdraw<O extends string>(
  row: { entry: Entry<O>; work: Work },
  at: string,
  outcome: O,
  { cancelled, reason }: { cancelled: O; reason: string },
) {
  const { entry, work: owed } = row;
  if (owed.sent) {
    owed.withdrawn = reason;
    entry.reason = `${reason} ${reasons.withdrawn}`;
    return;
  }
  const acted = entry.steps.some((s) => s.action !== null && s.outcome !== 'unattempted');
  close(row, at, acted || Object.keys(owed.lost).length ? cancelled : outcome, reason);
}

/** Mark the steps that one command carries, before it is sent. */
export function markSent(row: { entry: Entry<string>; work: Work }, sent: Sent) {
  row.work.sent = sent;
  for (const step of row.entry.steps) {
    if (sent.keys.includes(step.key)) {
      unknown(step, reasons.inFlight);
    }
  }
}

/** Keep the evidence of an earlier action whose result was lost beside the result of this one. */
export function noteLoss(owed: Work, step: RunStep) {
  const action = Object.hasOwn(owed.lost, step.key) ? owed.lost[step.key] : undefined;
  if (action === undefined) {
    return;
  }
  delete owed.lost[step.key];
  const note = `An earlier ${action} was sent and its result was lost.`;
  step.reasonForOutcome = brief(step.reasonForOutcome ? `${note} ${step.reasonForOutcome}` : note);
}

/** The Agent no longer has the result. A second loss ends the entry. */
export function lose<O extends string>(
  row: { entry: Entry<O>; work: Work },
  at: string,
  { whole }: { whole: boolean },
) {
  const { entry, work: owed } = row;
  const { keys, revision } = owed.sent!;
  const again = owed.losses > 0 || keys.some((key) => Object.hasOwn(owed.lost, key));
  owed.sent = null;
  if (whole) {
    owed.losses += 1;
    owed.lostRevision = revision;
  }
  for (const step of entry.steps) {
    if (keys.includes(step.key)) {
      owed.lost[step.key] = step.action ?? 'action';
      unknown(step);
    }
  }
  if (again || owed.withdrawn) {
    close(row, at, 'uncertain', again ? 'The result was lost twice.' : owed.withdrawn!);
  }
}

/**
 * Whether the workspace changed after a lost apply was sent. A plan without an action for a lost
 * step then does not show that the step is done, because it may only be no longer wanted.
 */
const isEdited = (owed: Work, revision: string) => owed.lostRevision !== revision;

/**
 * Whether an entry is uncertain only about what ran, because its latest plan shows that nothing is
 * left to do. An item that the plan leaves out may still need its action.
 */
export const leavesNothing = ({ entry, work: owed }: { entry: Entry<string>; work: Work }) =>
  entry.outcome === 'uncertain' &&
  entry.steps.every(
    (s) => s.action === null || s.outcome === 'verified' || owed.unneeded?.includes(s.key),
  );

/** The planner found that nothing is left to do for an item whose result was lost. */
function settleStep<S extends RunStep>({ reasonForOutcome: _old, ...step }: S, item: Item) {
  const found = { after: item.before, outcome: 'verified' as const };
  return { ...step, ...found, reasonForOutcome: reasons.checked };
}

/**
 * Settle the lost steps of an apply that a new plan shows as done, when nothing else of that plan
 * may run. The other steps stay as they are, and so does every step after an edit.
 */
export function settleDone(
  { entry, work: owed }: { entry: { steps: Attempt['steps'] }; work: Work },
  plan: Item[],
  revision: string,
) {
  if (isEdited(owed, revision)) {
    return;
  }
  const items = new Map(plan.map((item) => [item.key, item]));
  entry.steps = entry.steps.map((step) => {
    const item = items.get(step.key);
    if (item?.action !== null || item.held || !Object.hasOwn(owed.lost, step.key)) {
      return step;
    }
    delete owed.lost[step.key];
    return { ...settleStep(step, item), attribution: 'unconfirmed' as const };
  });
}

/**
 * Merge a new plan into the steps so far. A step with a result stays. The plan settles every item
 * whose result was lost, and replaces the rest. `settled` lists the items it found finished. An
 * apply gives the `revision` of the plan. A task gives none, because its planner holds or leaves
 * out an item that it no longer considers.
 */
export function replan(
  { entry, work: owed }: { entry: Entry<string>; work: Work },
  plan: Item[],
  { revision, whole }: { revision?: string; whole: boolean },
) {
  const edited = revision !== undefined && isEdited(owed, revision);
  if (edited) {
    // The steps now follow this plan, so undoing the edit would not make them the ones that ran.
    delete owed.lostRevision;
  }
  const items = new Map(plan.map((item) => [item.key, item]));
  const settled: Item[] = [];
  const kept: RunStep[] = [];
  for (const step of entry.steps) {
    const item = items.get(step.key);
    if (!Object.hasOwn(owed.lost, step.key)) {
      // A whole plan runs as one command, so an action it proposes again replaces the step.
      if (step.action !== null && step.outcome !== 'unattempted' && !(whole && item?.action)) {
        kept.push(step);
      }
    } else if (!item || item.held) {
      unknown(step, item ? `${reasons.lost} Now held: ${item.reason}` : reasons.lost);
      delete owed.lost[step.key];
      kept.push(step);
    } else if (item.action === null && edited) {
      unknown(step, reasons.edited);
      delete owed.lost[step.key];
      kept.push(step);
    } else if (item.action === null) {
      kept.push(settleStep(step, item));
      settled.push(item);
      delete owed.lost[step.key];
    }
  }
  owed.unneeded = kept
    .filter((s) => s.outcome === 'uncertain' && items.get(s.key)?.action === null)
    .map((s) => s.key);
  const done = new Set(kept.map((s) => s.key));
  const fresh = plan.filter((item) => !done.has(item.key));
  const quiet = whole ? [] : fresh.filter((i) => i.action === null && !i.held);
  entry.steps = [...kept, ...fresh.filter((item) => !quiet.includes(item)).map(unattempted)];
  return { quiet: quiet.length, settled };
}
