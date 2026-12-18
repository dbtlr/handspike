import { z } from 'zod';

import { instanceIdentitySchema, nodeIdentitySchema } from './identity.js';

// The status call: the Hub serves it at `statusPath` behind the version check and the
// credential check, and each Agent serves it as the call `status` on the Agent connection.
// The answer identifies the receiver and, on the Hub, the caller. A successful response
// can gain fields, so these schemas strip unknown keys.

/**
 * The Agent's answer. A 200 answer to the Hub's call confirms that the Agent accepts the Hub's
 * credential, which an update step needs before it succeeds.
 */
export const agentStatusSchema = z.object({
  /** The instance identity of the Agent process that answered. */
  instance: instanceIdentitySchema,
  /** The Node the Agent was paired as. */
  node: nodeIdentitySchema,
  program: z.literal('agent'),
  sudo: z.boolean().optional(),
  version: z.string(),
});

export type AgentStatus = z.infer<typeof agentStatusSchema>;

/** The Hub's answer, naming the caller its credential check accepted. */
export const hubStatusSchema = z.object({
  caller: z.object({
    /** The kind of the accepted credential: an Agent's or a CLI's. */
    kind: z.enum(['agent', 'cli']),
    /** The Node the credential belongs to. */
    node: nodeIdentitySchema,
  }),
  program: z.literal('hub'),
  version: z.string(),
});

export type HubStatus = z.infer<typeof hubStatusSchema>;
