import type { MiddlewareHandler } from 'hono';

import { decideVersion, versionHeader } from './version.js';
import type { Party, VersionPolicy } from './version.js';

/** What `versionCheck` stores in the request's context for the handlers behind it. */
export type VersionVariables = {
  /** The program and version the request's header named, once the check accepted it. */
  sender: Party;
};

/**
 * The version check of ADR-0040 as Hono middleware. It reads the `Handspike-Version` header and
 * decides it against the policy. A refusal is answered 426 with the refusal body and stops the
 * request, so it runs before any credential check. An acceptance stores the sender as `sender`
 * in the context and calls the next handler.
 */
export function versionCheck(policy: VersionPolicy): MiddlewareHandler<{
  Variables: VersionVariables;
}> {
  return async (context, next) => {
    const decision = decideVersion(context.req.header(versionHeader), policy);
    if (!decision.accepted) {
      return context.json(decision.answer, 426);
    }
    context.set('sender', decision.sender);
    return next();
  };
}
