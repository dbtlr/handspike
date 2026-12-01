import { z } from 'zod';

// The random identities an Agent sends to the Hub. Neither names the Node: the Node's identity is
// the stable name the Hub addresses it by (ADR-0001). These tell one start of the Agent, and one
// run of its state-shift log's sequence numbers, from another.

/**
 * An instance identity: the random name an Agent process picks when it starts and holds until it
 * exits. Every report and every answer to the update call carries it, so the Hub can tell a report
 * from the Agent an update started from one sent by the Agent that ran before (ADR-0041). A UUID in
 * lower case, such as `0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d`.
 */
export const instanceIdentitySchema = z.uuid().brand<'InstanceIdentity'>();

export type InstanceIdentity = z.infer<typeof instanceIdentitySchema>;

/**
 * A log identity: the random name an Agent gives its state-shift log whenever it creates the log
 * from scratch. The Hub keys each entry by the Node, the log identity, and the entry's sequence
 * (ADR-0003), so a log started afresh, with its sequences from 1 again, never collides with the
 * one before it. A UUID in lower case.
 */
export const logIdentitySchema = z.uuid().brand<'LogIdentity'>();

export type LogIdentity = z.infer<typeof logIdentitySchema>;

/** A new instance identity, random for each Agent process. */
export function newInstanceIdentity(): InstanceIdentity {
  return instanceIdentitySchema.parse(crypto.randomUUID());
}

/** A new log identity, random for each state-shift log an Agent creates. */
export function newLogIdentity(): LogIdentity {
  return logIdentitySchema.parse(crypto.randomUUID());
}
