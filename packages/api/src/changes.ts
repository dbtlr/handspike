import { z } from 'zod';

import { nodeName } from './connection.js';

const text = z.string().min(1);
export const publicReason = text.max(512);
/** The schema of a record drops this key without an error, so nothing could be kept under it. */
const itemKey = text.refine((key) => key !== '__proto__', 'A record cannot keep this key');
export const step = z.strictObject({
  action: text.nullable(),
  before: z.json(),
  key: itemKey,
  /** The action needs root. The Node runs it only for a bundle and actions that it approved. */
  privileged: z.literal(true).optional(),
  /** What the step is meant to leave, when the action and the item do not say it. */
  proposed: z.json().optional(),
  reason: text,
});
export type Step = z.infer<typeof step>;
export const steps = z
  .array(step)
  .refine((items) => new Set(items.map((i) => i.key)).size === items.length, 'Duplicate step key')
  .refine((items) => items.every((i) => i.action !== null || !i.privileged), 'No action to mark');
export const managed = z.record(text, z.json());
export const changeRequest = z.strictObject({
  handBack: z.boolean(),
  /** Approved steps that were sent and whose result was lost, for the recipe to confirm. */
  lost: steps.optional(),
  managed,
  otherGroups: z.record(text, z.json()).optional(),
  reviewed: steps.optional(),
});
export type ChangeRequest = z.infer<typeof changeRequest>;
/** How long an apply may run, and how long a privileged one may still start its native change. */
export const changeTimeout = 30 * 60 * 1000;
/** How much longer a privileged change may take to finish. Stopping a package tool breaks packages. */
export const changeGrace = 15 * 60 * 1000;
/** How long the Hub waits for the result. The root helper needs a minute to stop a change. */
export const changeWait = changeTimeout + changeGrace + 2 * 60 * 1000;
const result = z.discriminatedUnion('outcome', [
  z.strictObject({ after: z.json(), key: text, outcome: z.literal('verified'), state: z.json() }),
  z.strictObject({ key: text, outcome: z.enum(['failed', 'uncertain']), reason: publicReason }),
]);
export type StepResult = z.infer<typeof result>;
/** The recipe rejects what the workspace configures. Nothing ran. */
export const invalidWorkspace = z.strictObject({
  kind: z.literal('invalid'),
  reason: publicReason,
});
const confirmed = z.strictObject({ after: z.json(), key: text, state: z.json() });
/** A lost step whose intended effect the Node shows, whoever caused it. */
export type Confirmed = z.infer<typeof confirmed>;
const planning = z.strictObject({
  confirmed: z.array(confirmed).optional(),
  /** The recipe requires that a change runs only as it was reviewed. */
  exact: z.literal(true).optional(),
});
export const changeReply = z.discriminatedUnion('kind', [
  planning.extend({ kind: z.literal('planned'), steps }),
  planning.extend({
    kind: z.literal('blocked'),
    reason: publicReason,
    steps: steps.optional(),
  }),
  invalidWorkspace,
  z.strictObject({ kind: z.literal('stale'), reason: publicReason.optional() }),
  z.strictObject({
    kind: z.literal('applied'),
    /** What differs afterwards on the Node and is not one of the steps. */
    reason: publicReason.optional(),
    results: z.array(result),
  }),
]);
export type ChangeReply = z.infer<typeof changeReply>;

const planId = z.uuid();
const at = z.iso.datetime();
export const preview = z.strictObject({
  account: text,
  at,
  /** The Hub knows that the current code of the recipe requires exact review. */
  exact: z.literal(true).optional(),
  handBack: z.boolean(),
  kind: z.literal('plan'),
  node: nodeName,
  planId: planId.nullable(),
  reason: publicReason.optional(),
  revision: text.nullable(),
  steps,
  withdrawal: z.boolean(),
});
export type Preview = z.infer<typeof preview>;
const report = step.extend({
  after: z.json().optional(),
  /** The state was established by looking afterwards. It says nothing about who caused it. */
  attribution: z.literal('unconfirmed').optional(),
  outcome: z.enum(['verified', 'failed', 'uncertain', 'unattempted']),
  reasonForOutcome: publicReason.optional(),
});
export const attempt = z.strictObject({
  at,
  finishedAt: at.nullable(),
  kind: z.literal('apply'),
  /** It ended because the approval does not cover what is left. */
  needsReview: z.literal(true).optional(),
  node: nodeName,
  outcome: z.enum([
    'owed',
    'verified',
    'unchanged',
    'partial',
    'failed',
    'uncertain',
    'stale',
    'refused',
    'cancelled',
  ]),
  planId,
  reason: publicReason.optional(),
  steps: z.array(report),
});
export type Attempt = z.infer<typeof attempt>;
export const plans = z.strictObject({ entries: z.array(preview), recipe: nodeName });
export type Plans = z.infer<typeof plans>;
