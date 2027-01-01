import { z } from 'zod';

import { attempt, invalidWorkspace, managed, preview, publicReason, step } from './changes.js';
import { nodeName } from './connection.js';

const text = z.string().min(1);
const at = z.iso.datetime();
/**
 * A long upgrade can build from source. Bound each task start, inspection and action. A privileged
 * action must start its native change within this time, and may finish later.
 */
export const taskTimeout = 30 * 60 * 1000;

export const item = step.extend({
  held: z.literal(true).optional(),
  /** The record that matches an item needing nothing. It settles an action whose result was lost. */
  state: z.json().optional(),
});
export type Item = z.infer<typeof item>;
export const items = z
  .array(item)
  .refine((all) => new Set(all.map((i) => i.key)).size === all.length, 'Duplicate item key')
  .refine((all) => all.every((i) => !i.held || i.action === null), 'A held item has no action')
  .refine((all) => all.every((i) => i.action !== null || !i.privileged), 'No action to mark')
  .refine(
    (all) => all.every((i) => i.state === undefined || (i.action === null && !i.held)),
    'Only an item that needs nothing has a state',
  );

export const taskRequest = z.strictObject({
  /** The Agent sets this from its own options. It discards a value from the Hub. */
  allowApply: z.boolean().optional(),
  input: z.json(),
  /** Present to carry out one planned action. */
  item: item.optional(),
  known: z.record(text, z.array(text)),
  managed,
  name: text,
  otherGroups: z.record(text, z.json()),
  preview: z.boolean(),
  schedule: nodeName.nullable(),
  /**
   * The schedule has a list of Nodes that names this one. Absent otherwise, because an older Agent
   * does not answer a request with a field that it does not know.
   */
  scheduleNamesNode: z.literal(true).optional(),
  settings: z.json(),
});
export type TaskRequest = z.infer<typeof taskRequest>;

const moved = z.strictObject({
  after: z.json(),
  before: z.json(),
  key: text,
  state: z.json().optional(),
});
const also = z.array(moved).optional();
export const itemResult = z.discriminatedUnion('outcome', [
  z.strictObject({
    after: z.json(),
    also,
    outcome: z.literal('verified'),
    state: z.json().optional(),
  }),
  z.strictObject({ also, outcome: z.enum(['failed', 'uncertain']), reason: publicReason }),
]);
export type TaskItemResult = z.infer<typeof itemResult>;

export const finding = z.strictObject({
  id: text,
  message: publicReason,
  severity: z.enum(['warning', 'error']),
  subject: text,
});
export type Finding = z.infer<typeof finding>;
const subjects = z.array(text);
const check = z.discriminatedUnion('outcome', [
  z
    .strictObject({
      covered: subjects,
      findings: z.array(finding),
      outcome: z.literal('complete'),
      uncovered: subjects,
    })
    .refine((c) => c.findings.every((f) => c.covered.includes(f.subject)), 'Uncovered finding')
    .refine((c) => !c.uncovered.some((s) => c.covered.includes(s)), 'Contradictory coverage')
    .refine((c) => new Set(c.findings.map((f) => f.id)).size === c.findings.length, 'Repeated ID'),
  z.strictObject({ outcome: z.literal('failed'), reason: publicReason }),
]);
export type Check = z.infer<typeof check>;
export const checks = z.record(text, check);

export const taskReply = z.discriminatedUnion('kind', [
  z.strictObject({ items, kind: z.literal('items') }),
  z.strictObject({ kind: z.literal('blocked'), reason: publicReason }),
  invalidWorkspace,
  z.strictObject({ kind: z.literal('acted'), result: itemResult }),
  z.strictObject({ checks, kind: z.literal('checks') }),
]);
export type TaskReply = z.infer<typeof taskReply>;

const runStep = item.omit({ state: true }).extend({
  after: z.json().optional(),
  also: z.array(moved.omit({ state: true })).optional(),
  outcome: z.enum(['verified', 'failed', 'uncertain', 'unattempted']),
  reasonForOutcome: publicReason.optional(),
});
export type RunStep = z.infer<typeof runStep>;
const ended = z.enum(['complete', 'failed']);
const checkSummary = z.strictObject({
  cleared: subjects,
  opened: subjects,
  outcome: ended,
  reason: publicReason.optional(),
  uncovered: z.number(),
});
const operatorTrigger = z.strictObject({ kind: z.literal('operator') });
const scheduleTrigger = z.strictObject({ due: at, kind: z.literal('schedule'), name: nodeName });
export const run = z.strictObject({
  account: text,
  at,
  checks: z.record(text, checkSummary).optional(),
  finishedAt: at.nullable(),
  id: z.uuid(),
  input: z.json(),
  kind: z.literal('run'),
  node: nodeName,
  outcome: z.enum([
    'owed',
    'verified',
    'unchanged',
    'partial',
    'failed',
    'uncertain',
    'refused',
    'missed',
    'skipped',
    'cancelled',
    'planned',
  ]),
  quiet: z.number(),
  reason: publicReason.optional(),
  /** Null until the first attempt on the Node. */
  revision: text.nullable(),
  steps: z.array(runStep),
  task: text,
  trigger: z.discriminatedUnion('kind', [operatorTrigger, scheduleTrigger]),
});
export type Run = z.infer<typeof run>;
export const runs = z.strictObject({ entries: z.array(run), recipe: nodeName });
export type Runs = z.infer<typeof runs>;

export const unstarted = z.strictObject({
  at,
  count: z.number(),
  first: at,
  kind: z.literal('schedule'),
  last: at,
  outcome: z.enum(['missed', 'skipped']),
  reason: publicReason,
  schedule: nodeName,
});
export type Unstarted = z.infer<typeof unstarted>;

export const history = z.strictObject({
  entries: z.array(z.discriminatedUnion('kind', [preview, attempt, run, unstarted])),
  recipe: nodeName,
});
export type History = z.infer<typeof history>;

/** The entries that a cancellation withdrew. One stays owed until its action has a result. */
export const withdrawn = z.strictObject({
  entries: z.array(z.discriminatedUnion('kind', [attempt, run])),
  recipe: nodeName,
});
export type Withdrawn = z.infer<typeof withdrawn>;

export const runRequest = z.strictObject({
  input: z.json(),
  node: nodeName.optional(),
  preview: z.boolean(),
  task: text,
});
export type RunRequest = z.infer<typeof runRequest>;

export const storedCheck = z.strictObject({
  findings: z.array(finding.extend({ firstSeen: at, lastSeen: at })),
  lastComplete: at.nullable(),
  latest: z.strictObject({
    at,
    outcome: ended,
    reason: publicReason.optional(),
  }),
  uncovered: subjects,
});
export type StoredCheck = z.infer<typeof storedCheck>;
export const findings = z.strictObject({
  entries: z.array(storedCheck.extend({ check: text, node: nodeName, task: text })),
  recipe: nodeName,
  warning: publicReason.optional(),
});
export type Findings = z.infer<typeof findings>;
