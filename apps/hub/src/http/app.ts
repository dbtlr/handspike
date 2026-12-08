import { credentialCheck } from '@handspike/api/credential-middleware.js';
import type { Authenticate, CredentialVariables } from '@handspike/api/credential-middleware.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { apiPrefix, healthPath, reportPath, statusPath } from '@handspike/api/paths.js';
import { maxReportBytes, reportAnswerStatuses } from '@handspike/api/report.js';
import type { CaptureScope, Report } from '@handspike/api/report.js';
import type { HubStatus } from '@handspike/api/status.js';
import { versionCheck } from '@handspike/api/version-middleware.js';
import { hubPolicy } from '@handspike/api/version.js';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';

import type { HubCaller } from '../database/credentials.js';
import type { RecordReport } from '../database/reports.js';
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
  /**
   * The capture scope the Hub names for a Node in its answer to a recorded report, or `undefined`
   * for none. Absent when the Hub has no checkout of the Fleet configuration. It never throws and
   * runs outside the transaction that records the report (ADR-0043).
   */
  readonly captureScopeFor?: (node: NodeIdentity) => Promise<CaptureScope | undefined>;
  /**
   * Told of each report the Hub recorded, so the Hub can finish an apply for the Node (ADR-0031).
   * It is called only after the answer is returned, so none of its work delays the answer, and is
   * not waited for: a throw, or a rejection, is ignored.
   */
  readonly reportRecorded?: (node: NodeIdentity, report: Report) => unknown;
};

const notFound = (context: Context) => context.json({ code: 'not_found' } as const, 404);

/**
 * The Hub's HTTP application. Health answers first, outside both checks, since a supervisor and an
 * operator with curl send no `Handspike-Version` header and no credential. Every other path under
 * the API prefix sits behind the version check of ADR-0040 and then the credential check of
 * ADR-0042, so a refused version is answered 426 before the credential is looked at, and a refused
 * credential 401 before any route. The status call answers the Hub's version and the caller.
 *
 * The report route takes reports from an Agent only; to a CLI caller it does not exist. It reads
 * at most `maxReportBytes` of the body, refusing a larger one 413, and answers a body it cannot
 * take 400 `malformed`, a recorded report 200 with the Node's capture scope when the Hub has one, and a report whose log forked from the Hub's 409.
 */
export function hubApp({
  authenticate,
  readiness,
  recordReport,
  captureScopeFor,
  reportRecorded,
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
  app.post(
    reportPath,
    async (context, next) => (context.get('caller').kind === 'agent' ? next() : notFound(context)),
    bodyLimit({
      maxSize: maxReportBytes,
      onError: (context) => context.json({ code: 'too_large' } as const, 413),
    }),
    async (context) => {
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
      const captureScope = await captureScopeFor?.(node).catch(() => undefined);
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
      return context.json(
        captureScope === undefined ? answer : { ...answer, captureScope },
        reportAnswerStatuses.recorded,
      );
    },
  );
  app.all(`${apiPrefix}/*`, notFound);

  return app;
}
