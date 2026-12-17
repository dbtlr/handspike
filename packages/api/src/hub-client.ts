import type { z } from 'zod';

import { authorizationHeader, authorizationHeaderName } from './credential.js';
import { applyPath, hubRunPath, planPath, statePath } from './paths.js';
import {
  applyAnswerSchema,
  noFleetConfigurationSchema,
  notGrantedSchema,
  planAnswerSchema,
  runRecordSchema,
  stateAnswerSchema,
  stoppingSchema,
} from './requests.js';
import type { ApplyRequest, PlanRequest } from './requests.js';
import { formatParty, versionHeader, versionUnsupportedSchema } from './version.js';
import type { VersionUnsupported } from './version.js';

// The CLI's side of its requests to the Hub (ADR-0046). Each request carries the CLI's version
// header and its credential, goes only to the Hub origin of the pairing, and never follows a
// redirect. Each answer is read by its schema, and every other answer is a `HubRequestError` whose
// message names no credential.

/** The `fetch` the client sends through; tests pass their own. */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** Why a request got no answer the CLI can read. */
export type HubRequestProblem =
  /** No connection, or none that answered. */
  | { readonly kind: 'unreachable' }
  /** HTTP 401: the Hub does not hold the credential, or it was revoked. */
  | { readonly kind: 'unauthenticated' }
  /** HTTP 403: the caller's Node does not hold `grant`. */
  | { readonly kind: 'not-granted'; readonly grant: string }
  /** HTTP 404: the Hub holds no such run of the Node, or does not serve the request. */
  | { readonly kind: 'not-found' }
  /** HTTP 426: the Hub does not accept the CLI's version. */
  | { readonly kind: 'version-unsupported'; readonly answer: VersionUnsupported }
  /** HTTP 503: the Hub has no Fleet configuration checkout it can read. */
  | { readonly kind: 'no-fleet-configuration' }
  /** HTTP 503: the Hub is stopping, so it took on nothing. */
  | { readonly kind: 'stopping' }
  /** Any other status, or a body its schema does not read. */
  | { readonly kind: 'unexpected'; readonly status: number };

/** A request the Hub did not answer as the CLI can read. */
export class HubRequestError extends Error {
  readonly problem: HubRequestProblem;
  /** The Hub's origin the request went to. */
  readonly origin: string;

  constructor(problem: HubRequestProblem, origin: string) {
    super(`The request to the Hub at ${origin} failed: ${problem.kind}.`);
    this.name = 'HubRequestError';
    this.problem = problem;
    this.origin = origin;
  }
}

export type HubClientSettings = {
  /** The Hub's origin, from the CLI's credential file. */
  readonly origin: string;
  /** The CLI credential, sent only to `origin`. */
  readonly credential: string;
  /** The CLI's own version, which the version header names. */
  readonly version: string;
  readonly fetch?: Fetch;
};

export type RequestOptions = {
  /** Stops waiting for the answer. It does not stop what the Hub does with the request. */
  readonly signal?: AbortSignal;
};

export type HubClient = {
  /** Plans the Node's change; changes nothing. */
  plan: (options?: RequestOptions & PlanRequest) => Promise<z.output<typeof planAnswerSchema>>;
  /** Plans again, and pushes the plan when its digest is `digest`, or when the request allows omitting it. */
  apply: (
    digest?: string,
    options?: RequestOptions & Omit<ApplyRequest, 'digest'>,
  ) => Promise<z.output<typeof applyAnswerSchema>>;
  /** One run of the Node. */
  run: (run: string, options?: RequestOptions) => Promise<z.output<typeof runRecordSchema>>;
  /** What the Hub holds about the Node. */
  state: (options?: RequestOptions) => Promise<z.output<typeof stateAnswerSchema>>;
};

// Reads a refusal's body, or `undefined` when its schema does not read it.
async function bodyOf(response: Response): Promise<unknown> {
  return response.json().catch(() => undefined);
}

/** A client that sends the CLI's requests to the Hub at `origin`. */
export function hubClient({
  credential,
  fetch = globalThis.fetch,
  origin,
  version,
}: HubClientSettings): HubClient {
  const fail = (problem: HubRequestProblem): never => {
    throw new HubRequestError(problem, origin);
  };

  async function send<Schema extends z.ZodType>(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    schema: Schema,
    options: RequestOptions = {},
  ): Promise<z.output<Schema>> {
    let response: Response;
    try {
      response = await fetch(new URL(path, origin).href, {
        headers: {
          [authorizationHeaderName]: authorizationHeader(credential),
          [versionHeader]: formatParty({ program: 'cli', version }),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        method,
        // A redirect would send the credential to an origin other than the Hub of the pairing.
        redirect: 'manual',
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    } catch {
      options.signal?.throwIfAborted();
      return fail({ kind: 'unreachable' });
    }
    const status = response.status;
    const read = await bodyOf(response);
    switch (status) {
      case 200: {
        const parsed = schema.safeParse(read);
        return parsed.success ? parsed.data : fail({ kind: 'unexpected', status });
      }
      case 401: {
        return fail({ kind: 'unauthenticated' });
      }
      case 403: {
        const parsed = notGrantedSchema.safeParse(read);
        return parsed.success
          ? fail({ grant: parsed.data.grant, kind: 'not-granted' })
          : fail({ kind: 'unexpected', status });
      }
      case 404: {
        return fail({ kind: 'not-found' });
      }
      case 426: {
        const parsed = versionUnsupportedSchema.safeParse(read);
        return parsed.success
          ? fail({ answer: parsed.data, kind: 'version-unsupported' })
          : fail({ kind: 'unexpected', status });
      }
      case 503: {
        if (stoppingSchema.safeParse(read).success) {
          return fail({ kind: 'stopping' });
        }
        return noFleetConfigurationSchema.safeParse(read).success
          ? fail({ kind: 'no-fleet-configuration' })
          : fail({ kind: 'unexpected', status });
      }
      default: {
        return fail({ kind: 'unexpected', status });
      }
    }
  }

  return {
    apply: (digest, options) =>
      send(
        'POST',
        applyPath,
        {
          approveJobs: options?.approveJobs || undefined,
          approveNetwork: options?.approveNetwork,
          digest,
          sudoPassword: options?.sudoPassword,
        },
        applyAnswerSchema,
        options,
      ),
    plan: (options) =>
      send(
        'POST',
        planPath,
        { approveJobs: options?.approveJobs || undefined, sudo: options?.sudo || undefined },
        planAnswerSchema,
        options,
      ),
    run: (run, options) => send('GET', hubRunPath(run), undefined, runRecordSchema, options),
    state: (options) => send('GET', statePath, undefined, stateAnswerSchema, options),
  };
}
