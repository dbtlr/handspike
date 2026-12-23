import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { maxRequestBytes } from '@handspike/api/requests.js';
import type { Stopping } from '@handspike/api/requests.js';
import { versionCheck } from '@handspike/api/version-middleware.js';
import type { VersionPolicy } from '@handspike/api/version.js';
import { procedureNameSchema } from '@handspike/engine/fleet/procedures.js';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';

import type { InventoryRefreshAnswer } from '../inventory/refresh.js';
import type { Recovery } from '../network/recovery.js';
import {
  machineChoicesOf,
  rollbackRequestSchema,
  startRequestSchema,
} from '../procedures/start.js';
import type { RollbackRequest, StartAnswer, StartRequest } from '../procedures/start.js';
import type { OperatorRequests } from '../requests/requests.js';
import type { OperatorUpdateAnswer } from '../update/operator.js';
import { localProcedureRoute, localRollbackRoute, localRoute } from './paths.js';

// What the serving Hub serves on its local socket: the work of `node apply`,
// `node update`, `node inventory --refresh`, `procedure run` and `procedure rollback`, each through code
// the serving Hub already runs.

/** The work the local socket hands the serving Hub. */
export type LocalAppSettings = {
  readonly verify?: Recovery['verify'] | undefined;
  /** The Hub's own version: the socket serves only a command of the same version. */
  readonly version: string;
  /** The plan and the apply for the Node a command names, without the grant check. */
  readonly requests: OperatorRequests;
  /** The update steps for a Node, as an operator's ask. */
  readonly update: (node: NodeIdentity) => Promise<OperatorUpdateAnswer>;
  /** The inventory refresh for a Node. */
  readonly inventory: (node: NodeIdentity) => Promise<InventoryRefreshAnswer>;
  /** Starts a procedure; answers before any of it runs. */
  readonly startProcedure: (request: StartRequest) => Promise<StartAnswer>;
  /** Starts a rollback of a procedure's latest attempt; answers before any of it runs. */
  readonly startRollback: (request: RollbackRequest) => Promise<StartAnswer>;
  /** Warns the Hub's operator, as of work that failed. */
  readonly warn: (message: string) => void;
};

/**
 * The socket's version policy: the Hub alone, at exactly the serving Hub's version. A command of
 * another build is told to restart the Hub's service, since the command is the installed binary
 * and the serving Hub is the one left running from before.
 */
export function localPolicy(version: string): VersionPolicy {
  return {
    accepted: { from: version, to: version },
    callers: ['hub'],
    outsideRemedy: (sender) =>
      `The serving Hub is at version ${version} and this command at ${sender.version}, so restart the Hub's service to serve this build, then run the command again.`,
    receiver: { program: 'hub', version },
  };
}

const notFound = (context: Context) => context.json({ code: 'not_found' } as const, 404);

// The Node a route names, or `undefined` for a path parameter that is not a Node identity.
const nodeOf = (context: Context): NodeIdentity | undefined => {
  const parsed = nodeIdentitySchema.safeParse(context.req.param('node'));
  return parsed.success ? parsed.data : undefined;
};

/**
 * The local socket's HTTP application. It takes no credential: the socket's folder is the Hub
 * account's alone, so a caller that can reach it can open the database. Every path sits behind the
 * version check, which answers 426 with the version refusal. Plan and apply read a body of at
 * most the CLI's limit, refused 413 past it, and answer as the CLI's requests do. Update and
 * inventory answer 200 with how the work ended. A path it does not serve, or one naming no Node,
 * answers 404. Work that throws is warned of and answered 500 `failed`; the warning names the Node
 * and the error, never the body of the request, which can hold a sudo password.
 */
export function localApp(settings: LocalAppSettings): Hono {
  const app = new Hono();
  app.use('*', versionCheck(localPolicy(settings.version)));
  const limited = bodyLimit({
    maxSize: maxRequestBytes,
    onError: (context) => context.json({ code: 'too_large' } as const, 413),
  });
  // Serves `work` for the route's Node, answering 404 for a path that names none and 500 for work
  // that throws.
  const forNode =
    (work: (node: NodeIdentity, context: Context) => Promise<Response>) =>
    async (context: Context): Promise<Response> => {
      const node = nodeOf(context);
      if (node === undefined) {
        return notFound(context);
      }
      try {
        return await work(node, context);
      } catch (error) {
        settings.warn(
          `The Hub failed a command's work for ${node} on its local socket: ${error instanceof Error ? error.message : String(error)}`,
        );
        return context.json({ code: 'failed' } as const, 500);
      }
    };
  app.post(
    localRoute('plan'),
    limited,
    forNode(async (node, context) => settings.requests.plan(node, await context.req.text())),
  );
  app.post(
    localRoute('apply'),
    limited,
    forNode(async (node, context) => settings.requests.apply(node, await context.req.text())),
  );
  app.post(
    localRoute('update'),
    forNode(async (node, context) => context.json(await settings.update(node))),
  );
  app.post(
    localRoute('inventory'),
    forNode(async (node, context) => context.json(await settings.inventory(node))),
  );
  // Serves a start of the route's procedure, `what` for the warning, with a body of `schema`.
  const forProcedure =
    <Body extends z.ZodType>(
      what: string,
      schema: Body,
      start: (procedure: string, body: z.output<Body>) => Promise<StartAnswer>,
    ) =>
    async (context: Context): Promise<Response> => {
      const body = schema.safeParse(await context.req.json().catch(() => null));
      const procedure = procedureNameSchema.safeParse(context.req.param('procedure'));
      if (!procedure.success) {
        return notFound(context);
      }
      if (!body.success) {
        return context.json({ code: 'malformed' } as const, 400);
      }
      try {
        const answer = await start(procedure.data, body.data);
        switch (answer.outcome) {
          case 'no-fleet': {
            return context.json({ code: 'no_fleet_configuration' } as const, 503);
          }
          case 'stopping': {
            return context.json({ code: 'stopping' } satisfies Stopping, 503);
          }
          default: {
            return context.json(answer);
          }
        }
      } catch (error) {
        // The warning names the procedure and the error, never the input values.
        settings.warn(
          `The Hub failed to start ${what} ${procedure.data}: ${error instanceof Error ? error.message : String(error)}`,
        );
        return context.json({ code: 'failed' } as const, 500);
      }
    };
  app.post(
    localProcedureRoute,
    limited,
    forProcedure(
      'the procedure',
      startRequestSchema,
      async (procedure, { digest, from, inputs, machines, onFailure }) =>
        settings.startProcedure({
          digest,
          from,
          inputs: new Map(Object.entries(inputs)),
          machines: machineChoicesOf(machines),
          onFailure,
          procedure,
        }),
    ),
  );
  app.post(
    localRollbackRoute,
    limited,
    forProcedure('the rollback of', rollbackRequestSchema, async (procedure, body) =>
      settings.startRollback({
        digest: body.digest,
        machines: machineChoicesOf(body.machines),
        procedure,
      }),
    ),
  );
  if (settings.verify) {
    const verify = settings.verify;
    app.post(
      localRoute('verify-network'),
      limited,
      forNode(async (node, context) => {
        const body = z
          .strictObject({ identity: z.string().startsWith('/').optional() })
          .safeParse(await context.req.json().catch(() => null));
        if (!body.success) {
          return context.json({ code: 'malformed' }, 400);
        }
        return context.json(await verify(node, body.data.identity));
      }),
    );
  }
  app.notFound(notFound);
  return app;
}
