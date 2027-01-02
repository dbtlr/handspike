import { z } from 'zod';

export const nodeName = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u);
export const credential = z.string().regex(/^[a-f0-9]{64}$/u);
export const endpoint = z.object({
  anchor: z.string().min(1),
  origin: z.url({ protocol: /^https$/u }),
});
export const pairing = endpoint.extend({ node: nodeName, token: credential }).strict();
export type Pairing = z.infer<typeof pairing>;

const statusRow = z.discriminatedUnion('status', [
  z.object({ lastSeen: z.null(), node: nodeName, status: z.literal('unreported') }),
  z.object({
    lastSeen: z.iso.datetime(),
    node: nodeName,
    status: z.enum(['connected', 'disconnected']),
  }),
]);
export const statusRows = z.array(statusRow);
export type StatusRows = z.infer<typeof statusRows>;

/** Only the value 1 announces that the Agent understands scheduleNamesNode. */
export const namedSchedulesHeader = 'Handspike-Named-Schedules';

// Allow two missed heartbeats before either end disconnects.
export const heartbeatMs = 5000;
export const silenceMs = 3 * heartbeatMs;
