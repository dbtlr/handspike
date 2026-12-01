import type { InstanceIdentity } from '@handspike/api/identity.js';
import { apiPrefix, healthPath, updatePath } from '@handspike/api/paths.js';
import { versionCheck } from '@handspike/api/version-middleware.js';
import type { VersionVariables } from '@handspike/api/version-middleware.js';
import { agentPolicy, agentUpdatePolicy } from '@handspike/api/version.js';
import { Hono } from 'hono';
import type { Context } from 'hono';

// The answer to an API path that serves nothing yet, once its version check has passed.
const notFound = (context: Context) => context.json({ code: 'not_found' }, 404);

/** Why the Agent cannot serve its API, in one sentence, or `undefined` when it can. */
export type Readiness = () => string | undefined;

export type AgentAppSettings = {
  /** The Agent's own handspike version. */
  readonly version: string;
  /** This process's instance identity, which the update call's answer names. */
  readonly instance: InstanceIdentity;
  readonly readiness: Readiness;
};

/**
 * The Agent's HTTP application, in the Hub's shape (`apps/hub/src/http/app.ts`):
 *
 * - Health answers first, outside the version check, with the shared health schema as program
 *   `agent`: 200 when the state-shift log is open and at the latest migration, 503 with the cause
 *   otherwise.
 * - The update call, at `updatePath`, is registered next with its own check,
 *   `versionCheck(agentUpdatePolicy(version))`, which accepts the Hub at any version. It is
 *   registered before the general check so that check never sees it: Hono runs handlers in the
 *   order they are added, and the update handler answers without calling the next one. Until the
 *   update call is built, the path answers 404 `not_found` behind the same any-version check.
 * - Every other path under the API prefix sits behind `versionCheck(agentPolicy(version))`, which
 *   accepts only the Hub at the Agent's exact version, and answers 404 `not_found` until it serves
 *   something.
 *
 * The credential check, once built, runs after the version check on every path but health.
 */
export function agentApp({
  readiness,
  version,
}: AgentAppSettings): Hono<{ Variables: VersionVariables }> {
  const app = new Hono<{ Variables: VersionVariables }>();

  app.get(healthPath, (context) => {
    const cause = readiness();
    return cause === undefined
      ? context.json({ program: 'agent', status: 'ok', version } as const)
      : context.json({ cause, program: 'agent', status: 'unavailable', version } as const, 503);
  });

  app.use(updatePath, versionCheck(agentUpdatePolicy(version)));
  app.all(updatePath, notFound);

  app.use(`${apiPrefix}/*`, versionCheck(agentPolicy(version)));
  app.all(`${apiPrefix}/*`, notFound);

  return app;
}
