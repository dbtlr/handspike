import { credentialCheck } from '@handspike/api/credential-middleware.js';
import type { Authenticate, CredentialVariables } from '@handspike/api/credential-middleware.js';
import {
  authorizationHeaderName,
  bearerToken,
  credentialHash,
  unauthenticated,
} from '@handspike/api/credential.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { inventorySequenceHeader, publicationSchema } from '@handspike/api/inventory.js';
import {
  apiPrefix,
  applyPath,
  healthPath,
  hubRunRoute,
  inventoryPath,
  planPath,
  reportPath,
  statePath,
  statusPath,
} from '@handspike/api/paths.js';
import { readBody } from '@handspike/api/read-body.js';
import { maxReportBytes, reportAnswerStatuses } from '@handspike/api/report.js';
import type { Report } from '@handspike/api/report.js';
import { maxRequestBytes } from '@handspike/api/requests.js';
import type { HubStatus } from '@handspike/api/status.js';
import { versionCheck } from '@handspike/api/version-middleware.js';
import { hubPolicy } from '@handspike/api/version.js';
import { maxInventoryBytes } from '@handspike/engine/inventory/schema.js';
import { Hono } from 'hono';
import type { Context, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';

import type { HubCaller } from '../database/credentials.js';
import type { RecordInventory } from '../database/inventory.js';
import type { RecordReport } from '../database/reports.js';
import type { FleetAnswer } from '../fleet-answer.js';
import type { RequestHandlers } from '../requests/requests.js';
import { readReport } from './report.js';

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
  /** Records an Agent's report for its Node and gives the answer (ADR-0043). */
  readonly recordReport: RecordReport;
  /** Replaces the inventory of the Agent's current pairing (ADR-0049). */
  readonly recordInventory?: RecordInventory;
  /**
   * What the Hub names for a Node from the Fleet configuration in its answer to a recorded report:
   * its capture scope and check-in interval, each when it has one. Absent when the Hub has no
   * checkout of the Fleet configuration. It never throws and runs outside the transaction that
   * records the report (ADR-0043).
   */
  readonly fleetAnswerFor?: (node: NodeIdentity) => Promise<FleetAnswer>;
  /**
   * Told of each report the Hub recorded, so the Hub can finish an apply for the Node (ADR-0031).
   * It is called only after the answer is returned, so none of its work delays the answer, and is
   * not waited for: a throw, or a rejection, is ignored.
   */
  readonly reportRecorded?: (node: NodeIdentity, report: Report) => unknown;
  /**
   * The CLI's requests (ADR-0046), served to a CLI's credential only. Absent, the Hub serves none
   * of them, and answers each path 404.
   */
  readonly requests?: RequestHandlers;
};

type HubEnvironment = { Variables: CredentialVariables<HubCaller> };

const notFound = (context: Context) => context.json({ code: 'not_found' } as const, 404);

// A route served to one kind of caller only: to the other kind it does not exist.
const only =
  (kind: HubCaller['kind']): MiddlewareHandler<HubEnvironment> =>
  async (context, next) =>
    context.get('caller').kind === kind ? next() : notFound(context);

// A request body the Hub reads whole, refused 413 past `maxSize` bytes.
const limited = (maxSize: number) =>
  bodyLimit({
    maxSize,
    onError: (context) => context.json({ code: 'too_large' } as const, 413),
  });

/**
 * The Hub's HTTP application. Health answers first, outside both checks, since a supervisor and an
 * operator with curl send no `Handspike-Version` header and no credential. Every other path under
 * the API prefix sits behind the version check of ADR-0040 and then the credential check of
 * ADR-0042, so a refused version is answered 426 before the credential is looked at, and a refused
 * credential 401 before any route. The status call answers the Hub's version and the caller.
 *
 * The CLI's requests, plan, apply, the run read, and state, are served to a CLI caller only, and
 * to an Agent caller they do not exist; each acts on the caller's own Node.
 *
 * The report route takes reports from an Agent only; to a CLI caller it does not exist. It reads
 * at most `maxReportBytes` of the body, refusing a larger one 413, and answers a body it cannot
 * take 400 `malformed`, a recorded report 200 with the Node's capture scope and check-in interval
 * when the Hub has them, and a report whose log forked from the Hub's 409.
 */
export function hubApp({
  authenticate,
  readiness,
  recordReport,
  recordInventory,
  fleetAnswerFor,
  reportRecorded,
  requests,
  version,
}: HubAppSettings): Hono<HubEnvironment> {
  const app = new Hono<HubEnvironment>();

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
  if (requests !== undefined) {
    const node = (context: Context<HubEnvironment>) => context.get('caller').node;
    app.post(planPath, only('cli'), limited(maxRequestBytes), async (context) =>
      requests.plan(node(context), await context.req.text()),
    );
    app.post(applyPath, only('cli'), limited(maxRequestBytes), async (context) =>
      requests.apply(node(context), await context.req.text()),
    );
    app.get(hubRunRoute, only('cli'), (context) =>
      requests.run(node(context), context.req.param('run')),
    );
    app.get(statePath, only('cli'), (context) => requests.state(node(context)));
  }
  if (recordInventory !== undefined) {
    app.post(inventoryPath, only('agent'), limited(maxInventoryBytes), async (context) => {
      const token = bearerToken(context.req.header(authorizationHeaderName));
      if (token === undefined) {
        return unauthenticated();
      }
      const read = readBody(
        await context.req.text(),
        publicationSchema,
        'The inventory',
        'the Hub',
      );
      if (read.kind === 'malformed') {
        return context.json({ code: 'malformed' }, 400);
      }
      const result = recordInventory(credentialHash(token), read.value);
      if (result.outcome === 'unpaired') {
        return unauthenticated();
      }
      if (result.outcome === 'stale') {
        context.header(inventorySequenceHeader, String(result.sequence));
        return context.json({ code: 'stale' }, 409);
      }
      return context.body(null, 204);
    });
  }
  app.post(reportPath, only('agent'), limited(maxReportBytes), async (context) => {
    const read = readReport(await context.req.text());
    if (read.kind === 'malformed') {
      return context.json({ code: 'malformed', detail: read.detail } as const, 400);
    }
    const { node } = context.get('caller');
    const answer = recordReport(node, read.report);
    if (!('outcome' in answer)) {
      return context.json(answer, reportAnswerStatuses.conflict);
    }
    // Composed after the report is recorded, so the checkout can never change how it is.
    const fromFleet: FleetAnswer = (await fleetAnswerFor?.(node).catch(() => ({}))) ?? {};
    if (reportRecorded !== undefined) {
      // The answer is the Agent's; what the Hub does after the report is not, so it starts
      // after the answer is returned, and neither a throw nor a rejection escapes it.
      setTimeout(() => {
        void (async () => {
          try {
            await reportRecorded(node, read.report);
          } catch {
            // Ignored: the hook warns of its own failures.
          }
        })();
      }, 0);
    }
    return context.json({ ...answer, ...fromFleet }, reportAnswerStatuses.recorded);
  });
  app.all(`${apiPrefix}/*`, notFound);

  return app;
}
