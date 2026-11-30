import { z } from 'zod';

import { programs } from './version.js';

// The health endpoint, served by the Hub and later by the Agent. A supervisor, the test rig, and
// an operator with curl call it, and none of them sends the `Handspike-Version` header, so it sits
// outside the version check, and outside the credential check once one exists. It reveals the
// program and its version and nothing more: the 426 answer of ADR-0040 already reveals both.

/** Answered with HTTP 200: the service is ready to serve its API. */
export const healthyAnswerSchema = z.object({
  program: z.enum(programs),
  status: z.literal('ok'),
  version: z.string(),
});

/**
 * Answered with HTTP 503: the process is up but cannot serve its API, such as when its database
 * failed to open or is not at the latest migration.
 */
export const unavailableAnswerSchema = z.object({
  /** One sentence naming what is wrong. */
  cause: z.string(),
  program: z.enum(programs),
  status: z.literal('unavailable'),
  version: z.string(),
});

export const healthAnswerSchema = z.discriminatedUnion('status', [
  healthyAnswerSchema,
  unavailableAnswerSchema,
]);

export type HealthAnswer = z.infer<typeof healthAnswerSchema>;
