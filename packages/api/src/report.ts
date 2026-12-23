import { declaredPath } from '@handspike/engine/executor/path.js';
import { passwordlessSudoSchema } from '@handspike/engine/inventory/permissions.js';
import { needsFactsSchema } from '@handspike/engine/inventory/schema.js';
import { occurrenceSchema } from '@handspike/engine/jobs/schema.js';
import { packageScope } from '@handspike/engine/packages/schema.js';
import { keyLocation } from '@handspike/engine/settings/schema.js';
import { z } from 'zod';

import { activityPayloadSchema } from './activity.js';
import { driftSnapshotSchema } from './drift.js';
import {
  attemptIdentitySchema,
  instanceIdentitySchema,
  logIdentitySchema,
  runIdentitySchema,
} from './identity.js';
import { instantSchema } from './instant.js';
import { canonicalJson } from './json.js';
import type { JsonValue } from './json.js';
import { networkBarrier } from './network.js';
import { operationPayloadSchema, runPayloadSchema } from './run-entry.js';
import { semanticVersionSchema } from './version.js';

// The report, which the Agent sends to the Hub at `reportPath`, behind the version
// check and the Agent's credential. A report carries the entries of the Agent's state-shift log
// that the Hub does not hold yet, each chained to the ones before it by its digest, and the facts
// of the Agent the Hub keeps for its Node. The request refuses a field it does not know, as every
// request does; an answer ignores one, so both grow only by adding fields.

export { instantForm, instantSchema } from './instant.js';

/** The most entries one report carries. An Agent with more reports again at once. */
export const maxEntriesPerReport = 32;

/**
 * The most bytes of a report's body, as JSON, the Hub reads; it refuses a larger one unread. The
 * Agent fills a report up to `maxEntriesPerReport` entries and up to this, whichever comes first.
 */
export const maxReportBytes = 4 * 1024 * 1024;

/**
 * The most bytes of one entry's payload, as canonical JSON, the Agent logs, well under
 * `maxReportBytes`, so every entry fits a report with its facts. A capture source's result larger
 * than this is logged as failed, naming its size.
 */
export const maxEntryBytes = 1024 * 1024;

// Whether canonical JSON can write `value`: it cannot write -0, among what JSON text can carry.
function canonicallyWritable(value: unknown): boolean {
  try {
    canonicalJson(value);
    return true;
  } catch {
    return false;
  }
}

/** A SHA-256 digest in lower-case hex. */
export const digestSchema = z.string().regex(/^[0-9a-f]{64}$/u);

const sequenceSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

/**
 * Why the Agent started its log from nothing. The Hub records it with the gap a new log makes in
 * its Node's history. Each moved-aside origin names the folder under the Agent's `moved-aside/` the
 * old log went to.
 */
export const logOriginSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('first-start') }),
  /** A later version of the Agent had migrated the log past what this one reads. */
  z.strictObject({
    found: z.number().int(),
    kind: z.literal('moved-aside-newer'),
    movedAside: z.string().min(1),
  }),
  /**
   * The log was not a database, was corrupt, or held no log identity. `cause` is SQLite's primary
   * result code, `SQLITE_NOTADB` or `SQLITE_CORRUPT`, or `no-log-identity`.
   */
  z.strictObject({
    cause: z.string(),
    kind: z.literal('moved-aside-unreadable'),
    movedAside: z.string().min(1),
  }),
  /** The Agent's log and the Hub's had forked, as after a restore from a snapshot. */
  z.strictObject({ kind: z.literal('moved-aside-conflict'), movedAside: z.string().min(1) }),
]);

export type LogOrigin = z.infer<typeof logOriginSchema>;

/**
 * The kinds of log entry. Kinds only add; a Hub knows every kind up to its own version, and a version
 * that adds one migrates the Agent's log. `run` and `operation` carry a run's statuses.
 */
export const entryKinds = ['observed', 'run', 'operation', 'activity', 'occurrence'] as const;

export type EntryKind = (typeof entryKinds)[number];

/**
 * The form of a capture source id, as the engine's capture sources name themselves, such as `files`:
 * lower-case letters, digits, dots, and hyphens, starting with a letter. So no id is `__proto__`,
 * which sets an object's prototype instead of naming a field.
 */
export const captureSourceIdPattern = /^[a-z][a-z0-9.-]*$/u;

/**
 * The payload of an `observed` entry: one capture source's whole capture result, captured with its
 * data, absent, skipped, or failed. Only what the Hub folds by is checked; the rest is the
 * capture source's own JSON.
 */
export const observedPayloadSchema = z.looseObject({
  provider: z.string().regex(captureSourceIdPattern),
  status: z.enum(['captured', 'absent', 'skipped', 'failed']),
});

/** An entry as the Agent's log holds it, before its digest. */
export type EntryBody = {
  readonly sequence: number;
  /** When the Agent recorded it, by its own clock. The Hub's time is authoritative. */
  readonly occurredAt: string;
  readonly kind: EntryKind;
  readonly payload: JsonValue;
};

/**
 * An entry's digest: SHA-256 over the digest of the entry before it, or nothing for the first,
 * and the entry in canonical JSON. Two logs under one identity hold the same entries up to a
 * sequence exactly when their digests there are equal.
 */
export function entryDigest(previous: string | undefined, entry: EntryBody): string {
  const { kind, occurredAt, payload, sequence } = entry;
  return new Bun.CryptoHasher('sha256')
    .update(previous ?? '')
    .update('\n')
    .update(canonicalJson({ kind, occurredAt, payload, sequence }, 'entry'))
    .digest('hex');
}

/**
 * The sequence of the first entry whose digest is not `entryDigest` over the one before it,
 * starting from `previous`, or `undefined` when every digest chains.
 */
export function verifyChain(
  previous: string | undefined,
  entries: readonly ReportEntry[],
): number | undefined {
  let before = previous;
  for (const entry of entries) {
    if (entryDigest(before, entry) !== entry.digest) {
      return entry.sequence;
    }
    before = entry.digest;
  }
  return undefined;
}

// What each kind's payload must be, and what a report that breaks it is told.
const payloadRules: Record<EntryKind, { message: string; schema: z.ZodType }> = {
  activity: {
    message: 'An activity entry names an independent attempt or hold transition on this Node.',
    schema: activityPayloadSchema,
  },
  observed: {
    message:
      'An observed entry names its capture source, in the form of a capture source id, and its status.',
    schema: observedPayloadSchema,
  },
  occurrence: {
    message: 'An occurrence entry names a scheduled job and its start or outcome.',
    schema: occurrenceSchema,
  },
  operation: {
    message:
      'An operation entry names its run, its operation, and its status, with detail once it ends.',
    schema: operationPayloadSchema,
  },
  run: {
    message:
      'A run entry names its run and event, including the operation and phase at a network barrier.',
    schema: runPayloadSchema,
  },
};

export const reportEntrySchema = z
  .strictObject({
    digest: digestSchema,
    kind: z.enum(entryKinds),
    occurredAt: instantSchema,
    payload: z.json().refine(canonicallyWritable, 'Not a value canonical JSON can write.'),
    sequence: sequenceSchema,
  })
  .superRefine((entry, context) => {
    const { message, schema } = payloadRules[entry.kind];
    if (!schema.safeParse(entry.payload).success) {
      context.addIssue({ code: 'custom', message, path: ['payload'] });
    }
  });

export type ReportEntry = EntryBody & { readonly digest: string };

/** The last entry the Hub holds from a log, as a report's `after` and every answer name it. */
export const heldEntrySchema = z.strictObject({ digest: digestSchema, sequence: sequenceSchema });

export type HeldEntry = z.infer<typeof heldEntrySchema>;

// The same, as an answer names it: an answer ignores a field it does not know, at every depth.
const answeredEntrySchema = z.object({ digest: digestSchema, sequence: sequenceSchema });

/**
 * The most completed update attempts the Agent keeps and every report names: the whole list.
 */
export const completedAttemptsKept = 8;

/** A formula the Agent holds, at its version. */
export const heldFormulaSchema = z.strictObject({
  name: z.string().min(1),
  version: z.number().int().min(1),
});

/** The longest path a report or an answer carries, in characters. */
export const maxPathLength = 1024;

/**
 * The most declared files a capture scope names. With `maxPathLength` it bounds the capture scope
 * to about 1 MiB of an answer. The Hub names no capture scope for a Node whose own passes these
 * bounds, so an answer the Hub sends always parses.
 */
export const maxCaptureScopeFiles = 1024;

/** What the Agent finds out about its own Node, named in every report. */
export const nodeFactsSchema = z.strictObject({
  /** The home folder of the account the Agent runs in, as an absolute path. */
  home: z.string().startsWith('/').max(maxPathLength),
  /**
   * The platform as the Agent's runtime names it, such as `darwin` or `linux`. It is not the build
   * target an update call names.
   */
  platform: z.string().min(1).max(64),
});

export type NodeFacts = z.infer<typeof nodeFactsSchema>;

/** Whether the executor's path rule accepts the path as a declared one. */
function isDeclaredPath(path: string): boolean {
  try {
    declaredPath(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * A Node's capture scope: what the Fleet configuration has the Agent look at when it
 * captures. Each path is as the configuration declares it, so one under the home folder starts
 * with `~/`. It is part of an answer, so the Agent ignores a field of it that it does not know,
 * such as the `workspaceRoot` a Hub still names (`namedCaptureScope`).
 */
export const captureScopeSchema = z.object({
  /**
   * The paths of the files the Fleet configuration owns, in one fixed order, each once. Each is one
   * the path rule accepts (`declaredPath`): absolute, or starting with `~/`, with no `..` part.
   */
  files: z
    .array(
      z
        .string()
        .min(1)
        .max(maxPathLength)
        .refine(isDeclaredPath, 'A file path must be absolute or start with ~/, with no .. part.'),
    )
    .max(maxCaptureScopeFiles)
    .refine((files) => new Set(files).size === files.length, 'A file is named more than once.'),
  fullPasswordlessSudo: z.boolean().optional(),
  jobs: z
    .array(z.string().regex(/^[a-z_][a-z0-9_-]{0,63}$/u))
    .max(maxCaptureScopeFiles)
    .optional(),
  keys: z
    .array(
      keyLocation
        .strip()
        .refine((location) => Buffer.byteLength(JSON.stringify(location)) <= maxPathLength),
    )
    .max(maxCaptureScopeFiles)
    .optional(),
  needsFacts: needsFactsSchema.optional(),
  packages: packageScope
    .extend({ items: packageScope.shape.items.max(maxCaptureScopeFiles) })
    .optional(),
  passwordlessSudo: passwordlessSudoSchema.optional(),
});

export type CaptureScope = z.infer<typeof captureScopeSchema>;

/**
 * The workspace root a Hub names in every capture scope it gives. No capture reads a workspace
 * root any more, and the Fleet configuration no longer declares one, but an Agent from before
 * that requires the field in a capture scope, and would read no answer that leaves it out. The
 * Hub names this fixed value until no Agent inside its version window requires it.
 */
export const retiredWorkspaceRoot = '~/workspaces';

/** A capture scope as the Hub names it in an answer: with the workspace root older Agents require. */
export type NamedCaptureScope = CaptureScope & { readonly workspaceRoot: string };

/** `scope` as the Hub names it in an answer to a report. */
export const namedCaptureScope = (scope: CaptureScope): NamedCaptureScope => ({
  ...scope,
  workspaceRoot: retiredWorkspaceRoot,
});

/** The shortest check-in interval the Fleet configuration can set for a Node, in seconds. */
export const minCheckInIntervalSeconds = 10;

/** The longest check-in interval the Fleet configuration can set for a Node, in seconds: one day. */
export const maxCheckInIntervalSeconds = 86_400;

/**
 * A check-in interval the Fleet configuration sets for a Node, in whole seconds. The Hub
 * names nothing about the interval for a Node whose file sets a number outside these bounds, so an
 * answer the Hub sends always parses.
 */
export const checkInIntervalSchema = z
  .number()
  .int()
  .min(minCheckInIntervalSeconds)
  .max(maxCheckInIntervalSeconds);

/** A report from the Agent to the Hub. */
export const reportSchema = z
  .strictObject({
    /** The last entry the Agent takes the Hub to hold from `log`, or none. */
    after: heldEntrySchema.optional(),
    /** The Agent's completed update attempts, the whole list, newest first. */
    completedAttempts: z.array(attemptIdentitySchema).max(completedAttemptsKept),
    /**
     * The things whose kept desired state no longer holds, as the Agent re-checked them on this
     * check-in, or absent when it did not re-check, as in a prompt report.
     */
    drift: driftSnapshotSchema.optional(),
    /** The entries after `after`, in sequence order, each once. */
    entries: z.array(reportEntrySchema).max(maxEntriesPerReport),
    /** The formulas the Agent holds, each at its version. */
    formulas: z.array(heldFormulaSchema),
    instance: instanceIdentitySchema,
    /** The check-in interval the Agent runs at, in whole seconds. */
    intervalSeconds: z.number().int().min(1),
    log: z.strictObject({
      createdAt: instantSchema,
      identity: logIdentitySchema,
      origin: logOriginSchema,
    }),
    /**
     * The network change the Agent holds after, or absent when it holds after none. An Agent of a
     * version before this field never names its hold. The Hub takes up a hold it did not record, and
     * no report ends one.
     */
    networkHold: networkBarrier.optional(),
    /**
     * The Node's home folder and platform. An Agent at this version always names them; the field
     * is optional because a report grows only by adding fields, so the Hub also reads a report
     * from an Agent of a version before it.
     */
    node: nodeFactsSchema.optional(),
    /**
     * The running Agent's version, the Node's CLI's when the Agent can read it, and the build
     * target the Agent was built for when its build names one, such as `linux-x64-musl`.
     * `target` is optional because a report grows only by adding fields.
     */
    versions: z.strictObject({
      agent: semanticVersionSchema,
      cli: semanticVersionSchema.optional(),
      target: z.string().min(1).max(64).optional(),
    }),
  })
  .superRefine((report, context) => {
    let expected = (report.after?.sequence ?? 0) + 1;
    for (const [index, entry] of report.entries.entries()) {
      if (entry.sequence !== expected) {
        context.addIssue({
          code: 'custom',
          message: `Entry ${index} has sequence ${entry.sequence}; the report's entries follow \`after\` one by one, so it must be ${expected}.`,
          path: ['entries', index, 'sequence'],
        });
        return;
      }
      expected += 1;
    }
  });

export type Report = z.infer<typeof reportSchema>;

/** The Hub recorded the report, answered with HTTP 200. */
export const reportRecordedSchema = z.object({
  /**
   * The Node's capture scope, or absent when the Hub has none for the Node. The Agent keeps the
   * last one it was given, and an answer that names none leaves it as it is.
   */
  captureScope: captureScopeSchema.optional(),
  /**
   * The Node's check-in interval: the seconds its file in the Fleet configuration sets,
   * or `null` when the file sets none. Absent when the Hub has no checkout, the checkout does not
   * declare the Node, the Hub cannot read the Fleet configuration within its bound, or the file
   * sets a number outside `checkInIntervalSchema`. The Agent keeps a number and runs at it in
   * place of its service command's interval, drops what it keeps on `null` and runs at its service
   * command's, and keeps what it holds when the field is absent. When an answer changes the
   * interval it runs at, it replaces the wait under way and sends a prompt report.
   */
  checkInInterval: checkInIntervalSchema.nullable().optional(),
  /**
   * The runs of a procedure that the Hub gave up on, because the Node was away too long or the
   * procedure stopped while they were at work: the Agent starts no further operation of one and ends
   * it. Read before `last`, which lets a waiting operation start.
   */
  endRuns: z.array(runIdentitySchema).optional(),
  /** The last entry the Hub holds from `log`, or absent when it holds none. */
  last: answeredEntrySchema.optional(),
  log: logIdentitySchema,
  outcome: z.literal('recorded'),
});

/**
 * The Agent's log and the Hub's have forked, answered with HTTP 409. The Hub recorded the report's
 * entries up to the first that conflicts, or none for a log the Node used before its current one.
 * The Agent moves its log aside and starts a new one.
 */
export const reportConflictSchema = z.object({
  code: z.literal('log_conflict'),
  last: answeredEntrySchema.optional(),
  log: logIdentitySchema,
});

/** The statuses that carry an answer to a report. */
export const reportAnswerStatuses = { conflict: 409, recorded: 200 } as const;

/** Either answer; anything else is no answer, and the Agent tries again later. */
export const reportAnswerSchema = z.union([reportRecordedSchema, reportConflictSchema]);

export type ReportAnswer = z.infer<typeof reportAnswerSchema>;
