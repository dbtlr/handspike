import { credentialCheck } from '@handspike/api/credential-middleware.js';
import type { Authenticate, CredentialVariables } from '@handspike/api/credential-middleware.js';
import {
  authorizationHeaderName,
  bearerToken,
  credentialHash,
  unauthenticated,
} from '@handspike/api/credential.js';
import type { NodeIdentity, RunIdentity } from '@handspike/api/identity.js';
import { inventorySequenceHeader, publicationSchema } from '@handspike/api/inventory.js';
import {
  noPairingRequestCode,
  pairingRequestSchema,
  pairingRequestsFullCode,
} from '@handspike/api/pairing.js';
import type { PairingAnchorAnswer } from '@handspike/api/pairing.js';
import {
  apiPrefix,
  applyPath,
  buildsRoute,
  connectionPath,
  healthPath,
  hubRunRoute,
  inventoryPath,
  pairingAnchorPath,
  pairingRequestRoute,
  pairingRequestsPath,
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
import { binaryNames } from '@handspike/api/update.js';
import type { BinaryName } from '@handspike/api/update.js';
import { versionCheck } from '@handspike/api/version-middleware.js';
import type { VersionVariables } from '@handspike/api/version-middleware.js';
import { hubPolicy, parseParty, versionHeader } from '@handspike/api/version.js';
import type { VersionPolicy } from '@handspike/api/version.js';
import { maxInventoryBytes } from '@handspike/engine/inventory/schema.js';
import type { ConnectionData } from '@handspike/service/hub-connections.js';
import { Hono } from 'hono';
import type { Context, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';

import type { HubCaller } from '../database/credentials.js';
import type { RecordInventory } from '../database/inventory.js';
import type { PairingRequests } from '../database/pairing-requests.js';
import type { RecordReport } from '../database/reports.js';
import type { FleetAnswer } from '../fleet-answer.js';
import type { RequestHandlers } from '../requests/requests.js';
import { isBuildTarget } from '../update/builds.js';
import type { Builds } from '../update/builds.js';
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
  /** Records an Agent's report for its Node and gives the answer. */
  readonly recordReport: RecordReport;
  /** Replaces the inventory of the Agent's current pairing. */
  readonly recordInventory?: RecordInventory;
  /**
   * What the Hub names for a Node from the Fleet configuration in its answer to a recorded report:
   * its capture scope and check-in interval, each when it has one. Absent when the Hub has no
   * checkout of the Fleet configuration. It never throws and runs outside the transaction that
   * records the report.
   */
  readonly fleetAnswerFor?: (node: NodeIdentity) => Promise<FleetAnswer>;
  /** The runs the Hub gave up on that the Node's Agent has yet to end, which the answer names. */
  readonly runsToEnd?: (node: NodeIdentity) => readonly RunIdentity[];
  /**
   * Told of each report the Hub recorded, so the Hub can finish an apply for the Node.
   * It is called only after the answer is returned, so none of its work delays the answer, and is
   * not waited for: a throw, or a rejection, is ignored.
   */
  readonly reportRecorded?: (node: NodeIdentity, report: Report) => unknown;
  /**
   * The CLI's requests, served to a CLI's credential only. Absent, the Hub serves none
   * of them, and answers each path 404.
   */
  readonly requests?: RequestHandlers;
  /**
   * The pairing exchange: the certificate of the Hub's trust anchor, as PEM, the pairing
   * requests the Hub holds, and the Hub's clock. Absent, the Hub serves none of its paths.
   */
  readonly pairing?: {
    readonly anchor: string;
    readonly requests: Pick<PairingRequests, 'post' | 'read'>;
    readonly now: () => string;
  };
  /**
   * The Hub's builds at its own version, which the build download serves. Absent, the
   * download answers 404 for every build.
   */
  readonly builds?: Pick<Builds, 'present'>;
};

/**
 * What the listener passes the application with each request: how to upgrade it to the Agent
 * connection with `data`, answering whether it did. Without it the Hub opens no Agent connection.
 */
export type HubBindings = {
  readonly upgrade?: (request: Request, data: ConnectionData) => boolean;
};

type HubEnvironment = {
  Bindings: HubBindings;
  Variables: CredentialVariables<HubCaller> & VersionVariables;
};

const notFound = (context: Context) => context.json({ code: 'not_found' } as const, 404);

const isBinaryName = (name: string): name is BinaryName =>
  (binaryNames as readonly string[]).includes(name);

/** The most bytes the Hub reads of a pairing request, which holds three hashes and a Node identity. */
const maxPairingRequestBytes = 4096;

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
 * operator with curl send no `Handspike-Version` header and no credential. The three pairing paths
 * sit behind the version check and outside the credential check, since an
 * Agent that asks to be paired presents no credential. Every other path under the API prefix sits
 * behind the version check and then the credential check, so a refused version is
 * answered 426 before the credential is looked at, and a refused credential 401 before any route.
 * The status call answers the Hub's version and the caller.
 *
 * A pairing request is read whole up to a few KiB, refused 413 past it, and a body the Hub cannot
 * take is answered 400 `malformed`. A post past either limit on pending pairing requests is
 * answered 429, and a read of a signature the Hub does not hold 404. No answer says whether the
 * Hub knows a Node identity.
 *
 * Two paths admit an Agent at any version: the Agent connection and the build download.
 * Their version check takes a well-formed header naming an Agent whatever its version, and holds a
 * CLI to the window as every other path does; then the credential check, and only an Agent caller.
 * The Agent connection's path upgrades the request with the Node, the hash of the credential it
 * presented, so the connection's credential can be checked again, and the Agent's version as its
 * header named it, which the Hub then knows as the Node's Agent version. The build download,
 * `GET buildsRoute`, answers 200 with the bytes of the Hub's own version's build of `agent` or
 * `cli` for the target, streamed from the builds folder with their length, and 404 `not_found`
 * for a target the Hub does not build for, another program, or a build it does not hold.
 *
 * The CLI's requests, plan, apply, the run read, and state, are served to a CLI caller only, and
 * to an Agent caller they do not exist; each acts on the caller's own Node.
 *
 * The Hub checks the credential of a request with a body again once the body has arrived, and answers
 * 401 when its pairing has ended since. An apply is checked once more just before its push, and a
 * report and an inventory in the transaction that records them.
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
  runsToEnd,
  reportRecorded,
  requests,
  pairing,
  builds,
  version,
}: HubAppSettings): Hono<HubEnvironment> {
  const app = new Hono<HubEnvironment>();

  app.get(healthPath, (context) => {
    const cause = readiness();
    return cause === undefined
      ? context.json({ program: 'hub', status: 'ok', version } as const)
      : context.json({ cause, program: 'hub', status: 'unavailable', version } as const, 503);
  });

  const versions = versionCheck(hubPolicy(version));
  if (pairing !== undefined) {
    app.get(pairingAnchorPath, versions, (context) =>
      context.json({ anchor: pairing.anchor } satisfies PairingAnchorAnswer),
    );
    app.post(pairingRequestsPath, versions, limited(maxPairingRequestBytes), async (context) => {
      const read = readBody(
        await context.req.text(),
        pairingRequestSchema,
        'The pairing request',
        'the Hub',
      );
      if (read.kind === 'malformed') {
        return context.json({ code: 'malformed', detail: read.detail } as const, 400);
      }
      const posted = pairing.requests.post(read.value, pairing.now());
      return posted.kind === 'full'
        ? context.json({ code: pairingRequestsFullCode }, 429)
        : context.json(posted.answer);
    });
    app.get(pairingRequestRoute, versions, (context) => {
      const answer = pairing.requests.read(context.req.param('signature'), pairing.now());
      return answer === undefined
        ? context.json({ code: noPairingRequestCode }, 404)
        : context.json(answer);
    });
  }

  // The Agent connection and the build download admit an Agent at any version. They are
  // routed before the general checks, which a route that answers never reaches.
  const anyAgent: VersionPolicy = {
    accepted: 'any',
    callers: ['agent'],
    receiver: { program: 'hub', version },
  };
  const anyAgentCheck = versionCheck(anyAgent);
  const agentAtAnyVersion: MiddlewareHandler<{ Variables: VersionVariables }> = async (
    context,
    next,
  ) => {
    const header = context.req.header(versionHeader);
    const sender = header === undefined ? undefined : parseParty(header);
    return (sender?.program === 'agent' ? anyAgentCheck : versions)(context, next);
  };
  const credentials = credentialCheck(authenticate);
  // Whether the Hub still accepts the credential of a request it let in: a body can take long enough to
  // arrive that the pairing has ended since.
  const stillAccepted = (context: Context<HubEnvironment>): boolean => {
    const token = bearerToken(context.req.header(authorizationHeaderName));
    return token !== undefined && authenticate(token, context.get('caller').kind) !== undefined;
  };
  // The body of a request whose credential the Hub accepts, checked again once it has arrived.
  const bodyOf = async (context: Context<HubEnvironment>): Promise<string | undefined> => {
    const text = await context.req.text();
    return stillAccepted(context) ? text : undefined;
  };
  app.get(connectionPath, agentAtAnyVersion, credentials, only('agent'), (context) => {
    const token = bearerToken(context.req.header(authorizationHeaderName));
    const upgrade = context.env?.upgrade;
    if (token === undefined || upgrade === undefined) {
      return notFound(context);
    }
    const data = {
      credentialHash: credentialHash(token),
      node: context.get('caller').node,
      version: context.get('sender').version,
    };
    // Bun sends the upgrade's own answer once it succeeds, and ignores this one.
    return upgrade(context.req.raw, data)
      ? new Response(null)
      : context.json({ code: 'not_websocket' } as const, 400);
  });
  app.get(buildsRoute, agentAtAnyVersion, credentials, only('agent'), (context) => {
    const target = context.req.param('target');
    const program = context.req.param('program');
    const path =
      builds !== undefined && isBuildTarget(target) && isBinaryName(program)
        ? builds.present(program, target)
        : undefined;
    if (path === undefined) {
      return notFound(context);
    }
    const file = Bun.file(path);
    return new Response(file, {
      headers: {
        'Content-Length': String(file.size),
        'Content-Type': 'application/octet-stream',
      },
    });
  });
  app.all(connectionPath, agentAtAnyVersion, credentials, notFound);
  app.all(buildsRoute, agentAtAnyVersion, credentials, notFound);

  app.use(`${apiPrefix}/*`, versions, credentials);
  app.get(statusPath, (context) => {
    const { kind, node } = context.get('caller');
    return context.json({ caller: { kind, node }, program: 'hub', version } satisfies HubStatus);
  });
  if (requests !== undefined) {
    const node = (context: Context<HubEnvironment>) => context.get('caller').node;
    app.post(planPath, only('cli'), limited(maxRequestBytes), async (context) => {
      const body = await bodyOf(context);
      return body === undefined ? unauthenticated() : requests.plan(node(context), body);
    });
    app.post(applyPath, only('cli'), limited(maxRequestBytes), async (context) => {
      const body = await bodyOf(context);
      return body === undefined
        ? unauthenticated()
        : requests.apply(node(context), body, () => stillAccepted(context));
    });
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
    const token = bearerToken(context.req.header(authorizationHeaderName));
    const body = await bodyOf(context);
    if (token === undefined || body === undefined) {
      return unauthenticated();
    }
    const read = readReport(body);
    if (read.kind === 'malformed') {
      return context.json({ code: 'malformed', detail: read.detail } as const, 400);
    }
    const { node } = context.get('caller');
    // Checked once more in the transaction that records it.
    const answer = recordReport(node, read.report, credentialHash(token));
    if (!('outcome' in answer)) {
      return context.json(answer, reportAnswerStatuses.conflict);
    }
    if (answer.outcome === 'unpaired') {
      return unauthenticated();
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
    const endRuns = runsToEnd?.(node) ?? [];
    return context.json(
      { ...answer, ...fromFleet, ...(endRuns.length > 0 && { endRuns }) },
      reportAnswerStatuses.recorded,
    );
  });
  app.all(`${apiPrefix}/*`, notFound);

  return app;
}
