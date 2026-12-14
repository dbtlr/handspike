import { apiPrefix, healthPath } from '@handspike/api/paths.js';
import { Hono } from 'hono';
import type { Context } from 'hono';

// The answer to an API path the listener does not serve.
const notFound = (context: Context) => context.json({ code: 'not_found' }, 404);

/** Why the Agent cannot serve its API, in one sentence, or `undefined` when it can. */
export type Readiness = () => string | undefined;

export type AgentAppSettings = {
  /** The Agent's own handspike version. */
  readonly version: string;
  readonly readiness: Readiness;
};

/**
 * The Agent's HTTP listener, which serves health and nothing else (ADR-0054): every call the Hub
 * makes to an Agent travels over the Agent connection, so the listener takes no call and holds no
 * credential check.
 *
 * - Health answers outside any check, with the shared health schema as program `agent`, for the
 *   Agent's service manager and `service status`: 200 when the state-shift log is ready (see
 *   `LocalLog.readiness`), 503 with the cause otherwise.
 * - Every other path under the API prefix answers 404 `not_found`, paired or not, with no version
 *   check and no credential check.
 */
export function agentApp({ readiness, version }: AgentAppSettings): Hono {
  const app = new Hono();

  app.get(healthPath, (context) => {
    const cause = readiness();
    return cause === undefined
      ? context.json({ program: 'agent', status: 'ok', version } as const)
      : context.json({ cause, program: 'agent', status: 'unavailable', version } as const, 503);
  });

  app.all(`${apiPrefix}/*`, notFound);

  return app;
}
