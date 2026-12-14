import { credentialCheck } from '@handspike/api/credential-middleware.js';
import type { Authenticate, CredentialVariables } from '@handspike/api/credential-middleware.js';
import { credentialHash, sameHash } from '@handspike/api/credential.js';
import type { InstanceIdentity } from '@handspike/api/identity.js';
import { inventorySequenceHeader } from '@handspike/api/inventory.js';
import {
  apiPrefix,
  healthPath,
  inventoryPath,
  runsPath,
  statusPath,
  updatePath,
  withdrawPath,
} from '@handspike/api/paths.js';
import { readBody } from '@handspike/api/read-body.js';
import { maxRunBytes, runPushSchema, runWithdrawSchema } from '@handspike/api/run.js';
import type { AgentStatus } from '@handspike/api/status.js';
import { versionCheck } from '@handspike/api/version-middleware.js';
import { agentPolicy, agentUpdatePolicy } from '@handspike/api/version.js';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { z } from 'zod';

import type { RunAnswer, RunQueue } from '../runs/queue.js';
import type { Pairing } from '../state/credentials.js';
import type { Updater } from '../update/updater.js';

// The answer to an API path that serves nothing yet, once both checks have passed.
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
  /** Publish a fresh inventory and answer with its sequence (ADR-0049). */
  readonly refreshInventory?: (() => Promise<number | undefined>) | undefined;
  /**
   * What answers a push and a withdrawal (ADR-0044): the run queue, which a paired Agent starts
   * with its check-in loop before it serves. Absent, the run call and the withdrawal answer 404.
   */
  readonly runs?: Pick<RunQueue, 'push' | 'withdraw'> | undefined;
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
 * The Agent's HTTP application, in the Hub's shape (`apps/hub/src/http/app.ts`):
 *
 * - Health answers first, outside the version check and the credential check, with the shared
 *   health schema as program `agent`: 200 when the state-shift log is ready (see
 *   `LocalLog.readiness`), 503 with the cause otherwise.
 * - The update call, at `updatePath`, is registered next with its own version check,
 *   `versionCheck(agentUpdatePolicy(version))`, which accepts the Hub at any version, then the
 *   credential check. It is registered before the general checks so they never see it: Hono runs
 *   handlers in the order they are added, and the update handler answers without calling the next
 *   one. A `POST` there is the update call, answered as `update` answers it: the version check
 *   (step 1) and the credential check (step 2) of ADR-0041's order come first, so a refused call
 *   is answered before its body is read. Any other method, or an Agent with no `update`, answers
 *   404 `not_found` behind both checks.
 * - Every other path under the API prefix sits behind `versionCheck(agentPolicy(version))`, which
 *   accepts only the Hub at the Agent's exact version, then the credential check. The status call
 *   answers the Agent's version, its Node, and its instance; any other path answers 404
 *   `not_found` until it serves something.
 *
 * The credential check (ADR-0053) accepts only the Hub credential whose hash the pairing holds, and
 * answers every refusal with the same 401, so an unpaired Agent refuses every call but health.
 *
 * The run call, at `runsPath`, and the withdrawal, at `withdrawPath`, sit behind the same checks as
 * status (ADR-0044). Each reads at most `maxRunBytes` of the body, refusing a larger one 413
 * `too_large`, answers a body its schema refuses 400 `malformed`, naming the field and no value,
 * and otherwise answers what the run queue answers.
 */
export function agentApp({
  instance,
  pairing,
  readiness,
  refreshInventory,
  runs,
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

  app.use(`${apiPrefix}/*`, versionCheck(agentPolicy(version)), credentials);
  // An unpaired Agent refuses every call at the credential check, so only a paired one serves it.
  if (pairing !== undefined) {
    app.get(statusPath, (context) =>
      context.json({
        instance,
        ...(runs ? { sudo: true } : {}),
        node: pairing.node,
        program: 'agent',
        version,
      } satisfies AgentStatus),
    );
  }
  if (refreshInventory !== undefined) {
    app.post(
      inventoryPath,
      bodyLimit({
        maxSize: 0,
        onError: (context) => context.json({ code: 'too_large' }, 413),
      }),
      async (context) => {
        const sequence = await refreshInventory();
        if (sequence === undefined) {
          return context.json({ code: 'inventory_unavailable' }, 503);
        }
        context.header(inventorySequenceHeader, String(sequence));
        return context.body(null, 204);
      },
    );
  }
  if (runs !== undefined) {
    app.post(runsPath, ...runCall(runPushSchema, 'The push', runs.push));
    app.post(withdrawPath, ...runCall(runWithdrawSchema, 'The withdrawal', runs.withdraw));
  }
  app.all(`${apiPrefix}/*`, notFound);

  return app;
}

// The handlers of the run call or the withdrawal: the body limit, then reading the body by
// `schema` and answering what `answer` gives.
function runCall<Request, Body>(
  schema: z.ZodType<Request>,
  what: string,
  answer: (request: Request) => RunAnswer<Body>,
) {
  return [
    bodyLimit({
      maxSize: maxRunBytes,
      onError: (context) => context.json({ code: 'too_large' } as const, 413),
    }),
    async (context: Context) => {
      const read = readBody(await context.req.text(), schema, what, 'the Agent');
      if (read.kind === 'malformed') {
        return context.json({ code: 'malformed', detail: read.detail } as const, 400);
      }
      const { body, status } = answer(read.value);
      return context.json(body, status);
    },
  ] as const;
}
