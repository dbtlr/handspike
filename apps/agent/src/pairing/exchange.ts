import type { Fetch } from '@handspike/api/hub-client.js';
import {
  noPairingRequestCode,
  pairingAnchorAnswerSchema,
  pairingRequestAnswerSchema,
  pairingRequestsFullCode,
} from '@handspike/api/pairing.js';
import type { PairingRequest, PairingRequestAnswer } from '@handspike/api/pairing.js';
import {
  pairingAnchorPath,
  pairingRequestPath,
  pairingRequestsPath,
} from '@handspike/api/paths.js';
import { formatParty, versionHeader, versionUnsupportedSchema } from '@handspike/api/version.js';
import { trustAnchorOf } from '@handspike/service/verified-hub.js';

// The Agent's calls of the pairing exchange (ADR-0053). Each carries the Agent's version header
// and no credential, since the three pairing paths are outside the credential check. The anchor
// is taken without verifying the Hub, on that one call only; the post and the read go through a
// `fetch` that verifies the Hub by the anchor (`@handspike/service/verified-hub.js`). No call
// sends a credential or the pairing code, and no outcome here holds either.

/** How long the Agent waits for the Hub to answer one call of the exchange. */
export const exchangeTimeoutMs = 30_000;

/** The range of versions a Hub that answered 426 accepts, when its answer said. */
export type AcceptedVersions = { readonly from: string; readonly to: string };

/** What a call of the exchange got back, other than its answer. */
export type ExchangeFailure =
  /** HTTP 426: the Agent's version is outside the Hub's window (ADR-0040). */
  | { readonly kind: 'version-unsupported'; readonly accepted?: AcceptedVersions }
  /** The Hub could not be reached or verified, or gave an answer the Agent cannot read. */
  | { readonly kind: 'unreachable' };

/** What a post or a read of a pairing request got back. */
export type PairingRequestOutcome =
  | { readonly kind: 'answer'; readonly answer: PairingRequestAnswer }
  /** A read's 404: the Hub holds no pairing request with that signature. */
  | { readonly kind: 'not-held' }
  /** A post's 429: the Hub holds as many pending pairing requests as it keeps. */
  | { readonly kind: 'full' }
  | ExchangeFailure;

/** What taking the anchor got back. */
export type AnchorOutcome =
  | { readonly kind: 'anchor'; readonly anchor: string }
  /** The Hub served something that is not the certificate of a certificate authority. */
  | { readonly kind: 'not-an-anchor' }
  | ExchangeFailure;

const versionHeaders = (version: string) => ({
  [versionHeader]: formatParty({ program: 'agent', version }),
});

// Sends one call, answering its status and body, or `undefined` when it got no answer: a network
// or TLS failure, or no answer within `exchangeTimeoutMs`. Throws only when `signal` aborts.
async function call(
  send: Fetch,
  url: string,
  init: RequestInit,
  signal: AbortSignal,
): Promise<{ readonly status: number; readonly body: unknown } | undefined> {
  try {
    const response = await send(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(exchangeTimeoutMs)]),
    });
    const body: unknown = await response.json().catch(() => undefined);
    return { body, status: response.status };
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}

function versionRefusal(body: unknown): ExchangeFailure {
  const parsed = versionUnsupportedSchema.safeParse(body);
  return parsed.success
    ? { accepted: parsed.data.accepted, kind: 'version-unsupported' }
    : { kind: 'version-unsupported' };
}

const codeOf = (body: unknown): unknown =>
  typeof body === 'object' && body !== null && 'code' in body ? body.code : undefined;

// The one call that does not verify the Hub: the Agent holds no anchor yet to verify it by.
const unverified: Fetch = async (url, init) =>
  fetch(url, { ...init, keepalive: false, tls: { rejectUnauthorized: false } });

/**
 * Takes the Hub's trust anchor from `GET /api/v1/pairing/anchor` at `origin`. The Agent holds
 * nothing yet to verify the Hub by, so this one call accepts any certificate; it carries the
 * version header and nothing else. An anchor that is not a certificate authority's certificate is
 * `not-an-anchor`.
 */
export async function takeAnchor(
  origin: string,
  version: string,
  signal: AbortSignal,
): Promise<AnchorOutcome> {
  const got = await call(
    unverified,
    new URL(pairingAnchorPath, origin).href,
    { headers: versionHeaders(version), method: 'GET' },
    signal,
  );
  if (got === undefined) {
    return { kind: 'unreachable' };
  }
  if (got.status === 426) {
    return versionRefusal(got.body);
  }
  const parsed = pairingAnchorAnswerSchema.safeParse(got.body);
  if (got.status !== 200 || !parsed.success) {
    return { kind: 'unreachable' };
  }
  const anchor = trustAnchorOf(parsed.data.anchor);
  return anchor === undefined ? { kind: 'not-an-anchor' } : { anchor, kind: 'anchor' };
}

// Reads the answer to a post or a read of a pairing request.
function pairingRequestOutcome(
  got: { readonly status: number; readonly body: unknown } | undefined,
): PairingRequestOutcome {
  if (got === undefined) {
    return { kind: 'unreachable' };
  }
  const { body, status } = got;
  if (status === 426) {
    return versionRefusal(body);
  }
  if (status === 404 && codeOf(body) === noPairingRequestCode) {
    return { kind: 'not-held' };
  }
  if (status === 429 && codeOf(body) === pairingRequestsFullCode) {
    return { kind: 'full' };
  }
  const parsed = pairingRequestAnswerSchema.safeParse(body);
  return status >= 200 && status < 300 && parsed.success
    ? { answer: parsed.data, kind: 'answer' }
    : { kind: 'unreachable' };
}

/** Posts `request` to `POST /api/v1/pairing/requests` through the verified `send`. */
export async function postPairingRequest({
  origin,
  request,
  send,
  signal,
  version,
}: {
  readonly origin: string;
  readonly request: PairingRequest;
  readonly send: Fetch;
  readonly signal: AbortSignal;
  readonly version: string;
}): Promise<PairingRequestOutcome> {
  return pairingRequestOutcome(
    await call(
      send,
      new URL(pairingRequestsPath, origin).href,
      {
        body: JSON.stringify(request),
        headers: { 'Content-Type': 'application/json', ...versionHeaders(version) },
        method: 'POST',
      },
      signal,
    ),
  );
}

/** Reads the pairing request `signature` at `GET /api/v1/pairing/requests/<signature>`. */
export async function readPairingRequest({
  origin,
  send,
  signal,
  signature,
  version,
}: {
  readonly origin: string;
  readonly send: Fetch;
  readonly signal: AbortSignal;
  readonly signature: string;
  readonly version: string;
}): Promise<PairingRequestOutcome> {
  const url = new URL(pairingRequestPath(signature), origin).href;
  return pairingRequestOutcome(
    await call(send, url, { headers: versionHeaders(version), method: 'GET' }, signal),
  );
}
