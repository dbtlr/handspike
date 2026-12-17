import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { maxRequestBytes } from '@handspike/api/requests.js';
import { versionCheck } from '@handspike/api/version-middleware.js';
import type { VersionPolicy } from '@handspike/api/version.js';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';

import type { InventoryRefreshAnswer } from '../inventory/refresh.js';
import type { Recovery } from '../network/recovery.js';
import type { OperatorRequests } from '../requests/requests.js';
import type { OperatorUpdateAnswer } from '../update/operator.js';
import { localRoute } from './paths.js';

// What the serving Hub serves on its local socket (ADR-0054): the work of `node apply`,
// `node update` and `node inventory --refresh`, each through code the serving Hub already runs.

/** The work the local socket hands the serving Hub. */
export type LocalAppSettings = {
  readonly verify?: Recovery['verify'] | undefined;
  /** The Hub's own version: the socket serves only a command of the same version. */
  readonly version: string;
  /** The plan and the apply of ADR-0046 for the Node a command names, without the grant check. */
  readonly requests: OperatorRequests;
  /** The steps of ADR-0040 for a Node, as an operator's ask. */
  readonly update: (node: NodeIdentity) => Promise<OperatorUpdateAnswer>;
  /** The inventory refresh for a Node. */
  readonly inventory: (node: NodeIdentity) => Promise<InventoryRefreshAnswer>;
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
 * version check, which answers 426 with the refusal of ADR-0040. Plan and apply read a body of at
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
