import { z } from 'zod';

import { instantSchema } from './instant.js';

// Drift, as a scheduled check-in reports it (ADR-0032, ADR-0043): the things whose desired state,
// kept by the Agent since an operation reached it, no longer holds. It is a snapshot of the whole
// set, not a change, so the Hub replaces a Node's drift with each one it receives.

/** The most things one drift snapshot names. The rest are counted in `omitted`. */
export const maxDriftThings = 256;

/** The longest line of what was found that a drifted thing carries, in characters. */
export const maxDriftDetailLength = 512;

/**
 * How a kept thing failed its re-check:
 *
 * - `drifted`: the probe found it, and its check no longer holds.
 * - `unrecognized`: the probe found a shape the formula does not recognize (ADR-0032).
 * - `unchecked`: it could not be checked: its probe failed, the Agent no longer holds the formula
 *   version that reached it (ADR-0040), or its recorded form held what redaction would change.
 */
export const driftOutcomeSchema = z.enum(['drifted', 'unrecognized', 'unchecked']);

export type DriftOutcome = z.infer<typeof driftOutcomeSchema>;

/**
 * Why a thing could not be checked, when the Hub acts on it: `formula-version-lost` means the
 * Agent dropped the kept record because it no longer holds the formula version that reached the
 * thing (ADR-0040), so the Hub plans the thing again in the next plan an operator asks for, or
 * shows it there as not applied when it can plan no operation for it. A thing with no reason, or
 * one a Hub does not know, is only reported.
 */
export const driftReasonSchema = z.enum(['formula-version-lost']);

export type DriftReason = z.infer<typeof driftReasonSchema>;

/** One thing that does not hold, as the Agent reports it. */
export const driftedThingSchema = z.strictObject({
  /** What was found, or why it could not be checked, redacted (ADR-0028) and cut to fit. */
  detail: z.string().max(maxDriftDetailLength),
  formula: z.string().min(1),
  /** The version of the formula that reached the thing. */
  formulaVersion: z.number().int().min(1),
  outcome: driftOutcomeSchema,
  /** Optional, so an Agent that does not send it still validates (ADR-0040). */
  reason: driftReasonSchema.optional(),
  /** When the Agent first saw the thing with this outcome, by its own clock. */
  since: instantSchema,
  /** The operation id that names the thing, `<formula>:<subject>` (ADR-0031). */
  thing: z.string().min(1).max(1024),
});

export type DriftedThing = z.infer<typeof driftedThingSchema>;

/**
 * One kept thing whose formula handspike retired on purpose (ADR-0032): the Agent no longer checks
 * it, keeps what it kept, and changed nothing on the Node. It is lost coverage, not drift.
 */
export const retiredThingSchema = z.strictObject({
  formula: z.string().min(1),
  /** The version of the formula that reached the thing. */
  formulaVersion: z.number().int().min(1),
  /** When the Agent first found the thing's formula retired, by its own clock. */
  since: instantSchema,
  /** The operation id that names the thing, `<formula>:<subject>` (ADR-0031). */
  thing: z.string().min(1).max(1024),
});

export type RetiredThing = z.infer<typeof retiredThingSchema>;

const namesEachOnce = (things: readonly { thing: string }[]): boolean =>
  new Set(things.map((t) => t.thing)).size === things.length;

/** The things whose formula was retired, at most `maxDriftThings` of them, by thing. */
export const retiredThingsSchema = z.strictObject({
  /** How many more retired things the Agent keeps than `things` names. */
  omitted: z.number().int().min(0),
  things: z
    .array(retiredThingSchema)
    .max(maxDriftThings)
    .refine(namesEachOnce, 'A thing is named more than once.'),
});

export type RetiredThings = z.infer<typeof retiredThingsSchema>;

/** A report's drift snapshot. An empty `things` with nothing omitted means everything the Agent still checks holds. */
export const driftSnapshotSchema = z
  .strictObject({
    /** When the Agent re-checked, by its own clock. */
    checkedAt: instantSchema,
    /** How many more things did not hold than `things` names. */
    omitted: z.number().int().min(0),
    /**
     * The things the Agent stopped checking because their formula was retired, apart from `things`,
     * so they never crowd out drift. Optional, so an Agent that does not send it still validates
     * (ADR-0040); an Agent that sends it names every retired thing it keeps, up to the bound.
     */
    retired: retiredThingsSchema.optional(),
    /** The things that do not hold, ordered by `thing`, each once, at most `maxDriftThings`. */
    things: z.array(driftedThingSchema).max(maxDriftThings),
  })
  .refine((snapshot) => namesEachOnce(snapshot.things), 'A thing is named more than once.');

export type DriftSnapshot = z.infer<typeof driftSnapshotSchema>;

/**
 * One thing that does not hold, as the state answer gives it. `heardAt` is when the Hub first
 * heard of the thing with this outcome, which is authoritative; `since` is the Agent's account. An
 * answer ignores a field it does not know, so it grows only by adding fields (ADR-0040).
 */
export const driftStateSchema = z.object({
  detail: z.string(),
  formula: z.string(),
  formulaVersion: z.number().int(),
  heardAt: z.string(),
  outcome: driftOutcomeSchema,
  reason: driftReasonSchema.optional(),
  since: z.string(),
  thing: z.string(),
});

/**
 * One thing whose formula was retired, as the state answer gives it, with when the Hub first heard
 * of it as retired, which is authoritative; `since` is the Agent's account.
 */
export const retiredStateSchema = z.object({
  formula: z.string(),
  formulaVersion: z.number().int(),
  heardAt: z.string(),
  since: z.string(),
  thing: z.string(),
});

/** A Node's latest drift snapshot, as the state answer gives it. */
export const nodeDriftSchema = z.object({
  /** When the Agent re-checked, by its own clock. */
  checkedAt: z.string(),
  /** When the Hub received the snapshot. */
  heardAt: z.string(),
  omitted: z.number().int(),
  /** The things that lost coverage because their formula was retired: never drift. */
  retired: z.object({ omitted: z.number().int(), things: z.array(retiredStateSchema) }).optional(),
  things: z.array(driftStateSchema),
});
