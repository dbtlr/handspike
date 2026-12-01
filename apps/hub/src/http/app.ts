import { credentialCheck } from '@handspike/api/credential-middleware.js';
import type { Authenticate, CredentialVariables } from '@handspike/api/credential-middleware.js';
import { apiPrefix, healthPath, statusPath } from '@handspike/api/paths.js';
import type { HubStatus } from '@handspike/api/status.js';
import { versionCheck } from '@handspike/api/version-middleware.js';
import { hubPolicy } from '@handspike/api/version.js';
import { Hono } from 'hono';

import type { HubCaller } from '../database/credentials.js';

/** Why the Hub cannot serve its API, in one sentence, or `undefined` when it can. */
export type Readiness = () => string | undefined;

export type HubAppSettings = {
  /** The Hub's own handspike version. */
  readonly version: string;
  readonly readiness: Readiness;
  /**
   * Who presented a well-formed Agent or CLI credential whose kind is the caller's program, or
   * `undefined` for one the Hub does not hold, such as a revoked Node's.
   */
  readonly authenticate: Authenticate<HubCaller>;
};

/**
 * The Hub's HTTP application. Health answers first, outside both checks, since a supervisor and an
 * operator with curl send no `Handspike-Version` header and no credential. Every other path under
 * the API prefix sits behind the version check of ADR-0040 and then the credential check of
 * ADR-0042, so a refused version is answered 426 before the credential is looked at, and a refused
 * credential 401 before any route. The status call answers the Hub's version and the caller.
 */
export function hubApp({
  authenticate,
  readiness,
  version,
}: HubAppSettings): Hono<{ Variables: CredentialVariables<HubCaller> }> {
  const app = new Hono<{ Variables: CredentialVariables<HubCaller> }>();

  app.get(healthPath, (context) => {
    const cause = readiness();
    return cause === undefined
      ? context.json({ program: 'hub', status: 'ok', version } as const)
      : context.json({ cause, program: 'hub', status: 'unavailable', version } as const, 503);
  });

  app.use(`${apiPrefix}/*`, versionCheck(hubPolicy(version)), credentialCheck(authenticate));
  app.get(statusPath, (context) => {
    const { kind, node } = context.get('caller');
    return context.json({ caller: { kind, node }, program: 'hub', version } satisfies HubStatus);
  });
  app.all(`${apiPrefix}/*`, (context) => context.json({ code: 'not_found' }, 404));

  return app;
}
