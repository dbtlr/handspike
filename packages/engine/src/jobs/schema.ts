import { z } from 'zod';

import { sha256 } from '../capture/files.js';
import { declaredPath } from '../executor/path.js';
import { stableJson } from '../settings/values.js';

/** The rule for a job's name on the Node, in `jobs.yaml` and after a recipe's text is resolved. */
export const jobName = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/u);
const name = jobName;
const unique = (values: string[]) => new Set(values).size === values.length;
export const weekdays = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
const schedule = z.union([
  z.strictObject({
    everyMinutes: z
      .int()
      .positive()
      .refine((n) => 60 % n === 0),
  }),
  z.strictObject({
    at: z
      .array(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/u))
      .nonempty()
      .refine(unique),
    weekdays: z.array(z.enum(weekdays)).nonempty().refine(unique).optional(),
  }),
]);
export type Schedule = z.infer<typeof schedule>;
const literal = z
  .string()
  .max(4096)
  .refine((s) => s.isWellFormed() && !/[\0\r\n]/u.test(s));
const path = literal.refine((value) => {
  try {
    return value !== '/' && value !== '~' && value === declaredPath(value);
  } catch {
    return false;
  }
});
export const jobSchema = z
  .strictObject({
    command: path.refine((s) => s.startsWith('/')),
    args: z.array(literal).max(128).default([]),
    log: path,
    schedule,
    account: z
      .string()
      .regex(/^[a-z_][a-z0-9_-]{0,63}$/u)
      .optional(),
    availability: z.enum(['session', 'unattended']).default('session'),
    catchUp: z.boolean().default(false),
  })
  .refine(
    (job) => !job.account || job.log.startsWith('/'),
    'A named account needs an absolute log path.',
  );
export type Job = z.infer<typeof jobSchema>;
export const jobDocument = z.record(name, jobSchema);
export const jobInput = z
  .strictObject({
    name,
    job: jobSchema
      .safeExtend({
        availability: z.enum(['session', 'unattended']),
        args: z.array(literal).max(128),
        catchUp: z.boolean(),
      })
      .nullable(),
    system: z.boolean(),
  })
  .refine(
    (input) =>
      input.system || !input.job || (!input.job.account && input.job.availability === 'session'),
  );
export type JobInput = z.infer<typeof jobInput>;
export function jobDigest(job: Job) {
  // An older runner needs an attended reinstall even for the same declaration.
  return sha256(stableJson({ job, zoneHistory: true }));
}

const installation = z.string().regex(/^[a-zA-Z0-9-]{1,64}$/u);
const instant = z.iso.datetime({ precision: 3 });
export const timeZone = z
  .string()
  .min(1)
  .max(128)
  .refine((zone) => {
    try {
      return Boolean(new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone);
    } catch {
      return false;
    }
  });
const zoneHistory = z
  .array(z.strictObject({ since: instant, zone: timeZone }))
  .nonempty()
  .refine((periods) =>
    periods.every(
      ({ since }, i) => i === 0 || (since.endsWith(':00.000Z') && since > periods[i - 1]!.since),
    ),
  );
export const installedJob = z.strictObject({
  name,
  installation,
  installedAt: instant,
  schedule,
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
  system: z.boolean(),
  registered: z.boolean(),
  enabled: z.boolean().optional(),
  zones: zoneHistory.optional(),
});
export type InstalledJob = z.infer<typeof installedJob>;
export const jobState = z.strictObject({
  accounts: z.array(z.string()).optional(),
  zone: timeZone,
  session: z.boolean(),
  rows: z.array(installedJob),
});
export type JobState = z.infer<typeof jobState>;
export const occurrenceSchema = z
  .strictObject({
    name,
    installation,
    scheduledAt: instant,
    event: z.enum(['started', 'completed', 'failed', 'missed', 'overlap', 'unknown']),
    startedAt: instant.optional(),
    finishedAt: instant.optional(),
    exitCode: z.int().min(0).max(255).optional(),
    signal: z.int().min(1).max(127).optional(),
  })
  .refine(({ event, startedAt, finishedAt, exitCode, signal }) => {
    if (event === 'completed' || event === 'failed') {
      if (!startedAt || !finishedAt) {
        return false;
      }
      return event === 'completed'
        ? exitCode === 0 && signal === undefined
        : signal === undefined
          ? exitCode !== undefined && exitCode !== 0
          : exitCode === undefined;
    }
    if (finishedAt || exitCode !== undefined || signal !== undefined) {
      return false;
    }
    if (event === 'unknown') {
      return true;
    }
    return event === 'started' ? Boolean(startedAt) : !startedAt;
  });
export type Occurrence = z.infer<typeof occurrenceSchema>;
