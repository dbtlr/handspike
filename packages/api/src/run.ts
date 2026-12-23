import { z } from 'zod';

import { logIdentitySchema, runIdentitySchema } from './identity.js';
import { digestSchema } from './report.js';
import { operationIdentitySchema } from './run-entry.js';
import { sudoPasswordSchema } from './sudo.js';

export {
  maxOperationPayloadBytes,
  operationPayload,
  operationPayloadSchema,
  runPayloadSchema,
} from './run-entry.js';
export type { EndedStatus, OperationPayload, RunPayload } from './run-entry.js';

// The run call and the withdrawal, the calls `run` and `withdraw` the Hub makes on the
// Agent connection. A request refuses a field it does not know, at every level;
// an answer ignores one, so both grow only by adding.

/** The most operations one run holds. */
export const maxRunOperations = 512;

/** The most bytes of a push's body, as JSON, the Agent reads; it refuses a larger one unread. */
export const maxRunBytes = 4 * 1024 * 1024;

/** The most runs an Agent holds at once, counting the one it works. */
export const maxHeldRuns = 8;

export const networkChecks = z.enum(['agent', 'access', 'adoption']);
export type NetworkChecks = z.infer<typeof networkChecks>;

/** One operation of a pushed run: what it reaches, with what, after what. */
export const runOperationSchema = z.strictObject({
  /** Whether the planner marked it attended; a failed one stops the run. */
  attended: z.boolean(),
  /** Whether the planner marked it a barrier; a failed one stops the run. */
  barrier: z.boolean(),
  formula: z.string().min(1),
  formulaVersion: z.number().int().min(1),
  id: operationIdentitySchema,
  /** The desired state, in the shape the formula's own schema reads; that schema checks it. */
  inputs: z.json(),
  network: networkChecks.optional(),
  /** The operations of the run that must complete first. One the run does not hold fails it. */
  requires: z.array(operationIdentitySchema),
});

export type RunOperation = z.infer<typeof runOperationSchema>;

// The formulas that start no program that changes the Node. When the Agent stops during one,
// nothing of it runs on, and the next attempt looks at the real target before it changes anything.
const startsNoProgram: ReadonlySet<string> = new Set([
  'files.file',
  'files.link',
  'files.retire',
  'packages.updates',
  'scripts.move',
  'settings.key',
]);

/**
 * Whether an operation of unknown outcome can still be at work on the Node: it started programs, which
 * can outlive the Agent and their time limit. Nothing may start over such work without an operator.
 */
export const mayStillRun = (operation: {
  readonly formula: string;
  readonly outcomeUnknown: boolean;
}): boolean => operation.outcomeUnknown && !startsNoProgram.has(operation.formula);

/** A push: the Hub sends a run once, naming the log it holds as the Node's current one. */
export const runPushSchema = z
  .strictObject({
    log: logIdentitySchema,
    operations: z.array(runOperationSchema).min(1).max(maxRunOperations),
    run: runIdentitySchema,
    sudoPassword: sudoPasswordSchema.optional(),
  })
  .superRefine((push, context) => {
    const seen = new Set<string>();
    for (const [index, operation] of push.operations.entries()) {
      if (operation.network && !(operation.attended && operation.barrier)) {
        context.addIssue({
          code: 'custom',
          message: 'A network change must be an attended barrier.',
          path: ['operations', index, 'network'],
        });
      }
      if (seen.has(operation.id)) {
        context.addIssue({
          code: 'custom',
          message: `More than one operation has the identity ${operation.id}.`,
          path: ['operations', index, 'id'],
        });
      }
      seen.add(operation.id);
    }
  });

export type RunPush = z.infer<typeof runPushSchema>;

/** A withdrawal: the Hub settles a push that got no answer. */
export const runWithdrawSchema = z.strictObject({
  log: logIdentitySchema,
  run: runIdentitySchema,
});

export type RunWithdraw = z.infer<typeof runWithdrawSchema>;

/** Where an entry sits in the Agent's log: what the Hub learns from an answer before it holds it. */
export const entryPositionSchema = z.object({
  digest: digestSchema,
  log: logIdentitySchema,
  sequence: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
});

export type EntryPosition = z.infer<typeof entryPositionSchema>;

/** The run is accepted, at this entry of the Agent's log: HTTP 202 to a push, 200 to a withdrawal. */
export const runAcceptedSchema = z.object({
  entry: entryPositionSchema,
  outcome: z.literal('accepted'),
  run: runIdentitySchema,
});

/** The run is withdrawn, at this entry: HTTP 200 to a withdrawal. */
export const runWithdrawnSchema = z.object({
  entry: entryPositionSchema,
  outcome: z.literal('withdrawn'),
  run: runIdentitySchema,
});

/** The Agent's current log is not the one named; nothing was accepted or withdrawn. HTTP 409. */
export const logChangedSchema = z.object({ code: z.literal('log_changed') });

/** The run was withdrawn earlier; it is never carried out. HTTP 409. */
export const runWithdrawnRefusalSchema = z.object({ code: z.literal('withdrawn') });

/** The Agent holds as many runs as it may. HTTP 503. */
export const tooManyRunsSchema = z.object({ code: z.literal('too_many_runs') });

/**
 * The Agent stops to recover from its log if it cannot record the push or withdrawal.
 * The Hub treats HTTP 503 as no answer and settles the withdrawal after restart.
 */
export const agentEndingSchema = z.object({ code: z.literal('agent_ending') });

export type AgentEnding = z.infer<typeof agentEndingSchema>;

/** The HTTP status of an answer that accepts a push; a refusal is 409 or 503. */
export const runPushStatuses = { accepted: 202 } as const;

/** Every answer to a push; anything else is no answer. */
export const networkHeldSchema = z.object({ code: z.literal('network_held') });
export const runPushAnswerSchema = z.union([
  networkHeldSchema,
  runAcceptedSchema,
  logChangedSchema,
  runWithdrawnRefusalSchema,
  tooManyRunsSchema,
]);

export type RunPushAnswer = z.infer<typeof runPushAnswerSchema>;

/** Every answer to a withdrawal; anything else is no answer. */
export const runWithdrawAnswerSchema = z.union([
  runAcceptedSchema,
  runWithdrawnSchema,
  logChangedSchema,
]);

export type RunWithdrawAnswer = z.infer<typeof runWithdrawAnswerSchema>;
