import { credentialCheck } from '@handspike/api/credential-middleware.js';
import type { Authenticate, CredentialVariables } from '@handspike/api/credential-middleware.js';
import { credentialHash, sameHash } from '@handspike/api/credential.js';
import type { InstanceIdentity } from '@handspike/api/identity.js';
import { apiPrefix, healthPath, statusPath, updatePath } from '@handspike/api/paths.js';
import { versionCheck } from '@handspike/api/version-middleware.js';
import { agentPolicy, agentUpdatePolicy } from '@handspike/api/version.js';
import { Hono } from 'hono';
import type { Context } from 'hono';

import { agentStatus } from '../connection/calls.js';
import type { Pairing } from '../state/credentials.js';
import type { Updater } from '../update/updater.js';

// The answer to an API path the listener does not serve.
const notFound = (context: Context) => context.json({ code: 'not_found' }, 404);

/** Why the Agent cannot serve its API, in one sentence, or `undefined` when it can. */
export type Readiness = () => string | undefined;

/** The caller an accepted credential names: the Agent accepts only its Hub. */
export type AgentCaller = { readonly kind: 'hub' };

/** What the Agent's own API needs of its pairing: the Node, and the hash of the Hub credential. */
export type AppPairing = Pick<Pairing, 'node' | 'hubCredentialSha256'>;

export type AgentAppSettings = {
  /** The Agent's own handspike version. */
  readonly version: string;
  readonly readiness: Readiness;
  /**
   * What the app needs of the pairing the credential store held at start, or `undefined` when the
   * Agent is unpaired.
   */
  readonly pairing: AppPairing | undefined;
  /** This process's instance identity, which the status call answers. */
  readonly instance: InstanceIdentity;
  /**
   * What answers the update call (ADR-0041), which a paired Agent starts before it serves. Absent,
   * the update path answers 404 behind both checks.
   */
  readonly update?: Pick<Updater, 'call'> | undefined;
};

/**
 * The Agent's check of a Hub credential (ADR-0053): accepted only when its SHA-256 equals the hash
 * the pairing holds, compared in constant time. An unpaired Agent accepts none.
 */
export function hubCredentialCheck(pairing: AppPairing | undefined): Authenticate<AgentCaller> {
  // `credentialCheck` already refuses a kind other than the sender's, and the Agent's policies admit
  // only the Hub, so `kind === 'hub'` holds here; it stays as a second guard on the one credential
  // that can call an Agent.
  return (credential, kind) =>
    pairing !== undefined &&
    kind === 'hub' &&
    sameHash(credentialHash(credential), pairing.hubCredentialSha256)
      ? { kind }
      : undefined;
}

/**
 * The Agent's HTTP listener, in the Hub's shape (`apps/hub/src/http/app.ts`). The Hub's run call,
 * withdrawal and inventory refresh travel over the Agent connection (ADR-0054), and so does the
 * status call a push asks first, so the listener serves none of them:
 *
 * - Health answers first, outside the version check and the credential check, with the shared
 *   health schema as program `agent`: 200 when the state-shift log is ready (see
 *   `LocalLog.readiness`), 503 with the cause otherwise.
 * - The update call, at `updatePath`, sits behind its own version check,
 *   `versionCheck(agentUpdatePolicy(version))`, which accepts the Hub at any version, then the
 *   credential check, until it moves to the Agent connection too. A `POST` there is the update
 *   call, answered as `update` answers it: the version check (step 1) and the credential check
 *   (step 2) of ADR-0041's order come first, so a refused call is answered before its body is
 *   read. Any other method, or an Agent with no `update`, answers 404 `not_found` behind both
 *   checks. The credential check (ADR-0053) accepts only the Hub credential whose hash the pairing
 *   holds, and answers every refusal with the same 401, so an unpaired Agent refuses the call.
 * - The status call, at `statusPath`, which the update call's steps ask to confirm the Agent
 *   accepts the Hub's credential (ADR-0040, ADR-0053), until they move to the Agent connection
 *   too. It sits behind `versionCheck(agentPolicy(version))`, which accepts only the Hub at the
 *   Agent's exact version, then the same credential check, and answers the Agent's version, its
 *   Node, and its instance; it names no `sudo`, since the listener serves no run.
 * - Every other path under the API prefix answers 404 `not_found`, paired or not, with no check.
 */
export function agentApp({
  instance,
  pairing,
  readiness,
  update,
  version,
}: AgentAppSettings): Hono<{ Variables: CredentialVariables<AgentCaller> }> {
  const app = new Hono<{ Variables: CredentialVariables<AgentCaller> }>();
  const credentials = credentialCheck(hubCredentialCheck(pairing));

  app.get(healthPath, (context) => {
    const cause = readiness();
    return cause === undefined
      ? context.json({ program: 'agent', status: 'ok', version } as const)
      : context.json({ cause, program: 'agent', status: 'unavailable', version } as const, 503);
  });

  app.use(updatePath, versionCheck(agentUpdatePolicy(version)), credentials);
  if (update !== undefined) {
    app.post(updatePath, async (context) => {
      const { body, status } = await update.call(context.req.raw, context.get('sender').version);
      return context.json(body, status);
    });
  }
  app.all(updatePath, notFound);

  app.use(statusPath, versionCheck(agentPolicy(version)), credentials);
  // An unpaired Agent refuses every call at the credential check, so only a paired one serves it.
  if (pairing !== undefined) {
    app.get(statusPath, (context) =>
      context.json(agentStatus({ instance, node: pairing.node, servesRuns: false, version })),
    );
  }
  app.all(statusPath, notFound);

  app.all(`${apiPrefix}/*`, notFound);

  return app;
}
