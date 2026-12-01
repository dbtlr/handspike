import { healthPath, apiPrefix } from '@handspike/api/paths.js';
import { versionCheck } from '@handspike/api/version-middleware.js';
import type { VersionVariables } from '@handspike/api/version-middleware.js';
import { hubPolicy } from '@handspike/api/version.js';
import { Hono } from 'hono';

/** Why the Hub cannot serve its API, in one sentence, or `undefined` when it can. */
export type Readiness = () => string | undefined;

export type HubAppSettings = {
  /** The Hub's own handspike version. */
  readonly version: string;
  readonly readiness: Readiness;
};

/**
 * The Hub's HTTP application. Health answers first, outside the version check, since a
 * supervisor and an operator with curl send no `Handspike-Version` header. Every other path under
 * the API prefix sits behind the check of ADR-0040.
 */
export function hubApp({
  version,
  readiness,
}: HubAppSettings): Hono<{ Variables: VersionVariables }> {
  const app = new Hono<{ Variables: VersionVariables }>();

  app.get(healthPath, (context) => {
    const cause = readiness();
    return cause === undefined
      ? context.json({ program: 'hub', status: 'ok', version } as const)
      : context.json({ cause, program: 'hub', status: 'unavailable', version } as const, 503);
  });

  app.use(`${apiPrefix}/*`, versionCheck(hubPolicy(version)));
  app.all(`${apiPrefix}/*`, (context) => context.json({ code: 'not_found' }, 404));

  return app;
}
