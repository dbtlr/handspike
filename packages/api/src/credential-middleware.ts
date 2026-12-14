import type { MiddlewareHandler } from 'hono';

import {
  authorizationHeaderName,
  bearerToken,
  parseCredential,
  unauthenticated,
} from './credential.js';
import type { CredentialKind } from './credential.js';
import type { VersionVariables } from './version-middleware.js';

/** What `credentialCheck` stores in the request's context, beside the version check's `sender`. */
export type CredentialVariables<Caller> = VersionVariables & {
  /** What the receiver's `authenticate` gave for the accepted credential. */
  caller: Caller;
};

/**
 * The receiver's own check of a well-formed credential whose kind is the sender's program: the
 * caller it belongs to, or `undefined` to refuse it, as an unknown or revoked one is.
 */
export type Authenticate<Caller> = (credential: string, kind: CredentialKind) => Caller | undefined;

/**
 * The credential check of ADR-0053 as Hono middleware. It runs after `versionCheck`, whose `sender`
 * it reads, so a refused version is answered 426 before any credential is looked at. It refuses a
 * missing or malformed `Authorization` header, a credential whose kind is not the sender's program,
 * and one `authenticate` does not accept, each with the same fixed 401 answer of `unauthenticated`.
 * An accepted credential stores the caller as `caller` and calls the next handler.
 */
export function credentialCheck<Caller>(
  authenticate: Authenticate<Caller>,
): MiddlewareHandler<{ Variables: CredentialVariables<Caller> }> {
  return async (context, next) => {
    const sender: VersionVariables['sender'] | undefined = context.get('sender');
    if (sender === undefined) {
      throw new Error('credentialCheck runs only after versionCheck has accepted the sender.');
    }
    const credential = bearerToken(context.req.header(authorizationHeaderName));
    const kind = credential === undefined ? undefined : parseCredential(credential);
    if (credential === undefined || kind === undefined || kind !== sender.program) {
      return unauthenticated();
    }
    const caller = authenticate(credential, kind);
    if (caller === undefined) {
      return unauthenticated();
    }
    context.set('caller', caller);
    return next();
  };
}
