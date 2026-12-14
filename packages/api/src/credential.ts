import { z } from 'zod';

import type { Program } from './version.js';

// The bearer credentials of ADR-0042. Each call between the Hub and an Agent, and each request from
// a CLI to the Hub, carries one in the `Authorization` header, and the receiver checks it after the
// `Handspike-Version` header, by its SHA-256 hash. The header's form, the three prefixes, the length,
// and the 401 answer are a contract with every version, as the version check is.

/**
 * The kinds of credential, each named for the program that presents it, which is the program the
 * `Handspike-Version` header of the same call names.
 */
export const credentialKinds = ['agent', 'hub', 'cli'] as const satisfies readonly Program[];

export type CredentialKind = (typeof credentialKinds)[number];

/** The header that carries the credential. */
export const authorizationHeaderName = 'Authorization';

// A credential: `hs_`, its kind, `_`, then 32 random bytes in base64url without padding, which is
// 43 characters. `$` without the `m` flag matches only the end of the text.
const credentialGrammar = /^hs_(agent|hub|cli)_[A-Za-z0-9_-]{43}$/u;

function isCredentialKind(text: string): text is CredentialKind {
  return (credentialKinds as readonly string[]).includes(text);
}

/** A new credential of `kind`: its prefix and 32 random bytes written in base64url. */
export function newCredential(kind: CredentialKind): string {
  return `hs_${kind}_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')}`;
}

/**
 * The kind of a credential, or `undefined` for text that is not one. The grammar is exact: a known
 * prefix and 43 base64url characters, with nothing before or after.
 */
export function parseCredential(text: string): CredentialKind | undefined {
  const kind = credentialGrammar.exec(text)?.[1];
  return kind !== undefined && isCredentialKind(kind) ? kind : undefined;
}

/** A credential of one kind, as a schema field. Its issue names no value. */
export function credentialSchema(kind: CredentialKind) {
  return z
    .string()
    .refine((text) => parseCredential(text) === kind, `Not a credential of kind ${kind}.`);
}

/** The SHA-256 of a credential, 64 hexadecimal digits in lower case, as a receiver keeps it. */
export const credentialHashSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/u)
  .brand<'CredentialHash'>();

export type CredentialHash = z.infer<typeof credentialHashSchema>;

/**
 * The hash a receiver keeps and looks a credential up by. A 256-bit random token needs no salt or
 * slow hash: nothing about it can be guessed, and its SHA-256 reveals nothing (ADR-0042).
 */
export function credentialHash(credential: string): CredentialHash {
  return credentialHashSchema.parse(
    new Bun.CryptoHasher('sha256').update(credential).digest('hex'),
  );
}

/**
 * Whether two hashes are equal, compared in constant time, so how long a refusal takes says
 * nothing about how much of a kept hash a presented credential matched. Hashes of different
 * lengths are unequal.
 */
export function sameHash(presented: string, kept: string): boolean {
  if (presented.length !== kept.length) {
    return false;
  }
  let difference = 0;
  for (let index = 0; index < kept.length; index += 1) {
    // oxlint-disable-next-line no-bitwise -- a constant-time comparison is bitwise by nature.
    difference |= presented.charCodeAt(index) ^ kept.charCodeAt(index);
  }
  return difference === 0;
}

/**
 * The token of an `Authorization` header in the `Bearer` form, or `undefined` for any other value:
 * the scheme `Bearer` in any case, exactly one space, and one token with no space in it.
 */
export function bearerToken(header: string | undefined): string | undefined {
  return header === undefined ? undefined : /^bearer ([^\s]+)$/iu.exec(header)?.[1];
}

/** The `Authorization` header's value for a credential. */
export function authorizationHeader(credential: string): string {
  return `Bearer ${credential}`;
}

/**
 * The one answer to every refused credential, missing, malformed, unknown, revoked, or of the wrong
 * kind alike: HTTP 401, `WWW-Authenticate: Bearer`, and the body `{"code":"unauthenticated"}`. It
 * never says which check failed.
 */
export function unauthenticated(): Response {
  return new Response('{"code":"unauthenticated"}', {
    headers: { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer' },
    status: 401,
  });
}

// The origin a URL names when it names nothing else: one of `schemes`, with no user, path, query,
// or fragment. `URL` writes the host in lower case and drops a default port.
function originOf(text: string, schemes: readonly string[]): string | undefined {
  if (!URL.canParse(text)) {
    return undefined;
  }
  const url = new URL(text);
  const originOnly =
    schemes.includes(url.protocol) &&
    url.username === '' &&
    url.password === '' &&
    url.pathname === '/' &&
    !text.includes('?') &&
    !text.includes('#');
  return originOnly ? url.origin : undefined;
}

/**
 * The Hub's origin: the scheme, host, and port at which an Agent and the CLI reach the Hub's API,
 * such as `https://hub.example.com:7420`, written as `new URL(origin).origin` writes it. The Hub
 * serves only TLS, so the scheme is `https` (ADR-0053). A credential goes only to the origin its
 * Agent paired at.
 */
export const hubOriginSchema = z
  .string()
  .refine((text) => originOf(text, ['https:']) === text, 'Not an https origin.');

/**
 * The origin an operator's Hub URL names, such as `https://hub.example.com:7420` for
 * `https://Hub.example.com:7420/`, or `undefined` when the URL is not https, or names a user, a
 * path, a query, or a fragment as well.
 */
export function hubOriginOf(text: string): string | undefined {
  return originOf(text, ['https:']);
}

/** A Hub URL an operator gives, which `hubOriginOf` turns into the Hub's origin. */
export const hubUrlSchema = z
  .string()
  .refine(
    (text) => hubOriginOf(text) !== undefined,
    'Give the Hub URL as its scheme, host, and port only, such as https://hub.example.com:7420. The Hub serves only https.',
  );

/**
 * The origin of an Agent's listener that an operator's URL names, such as
 * `http://node-a.example.com:7421`, or `undefined` when the URL is not http or https, or names more
 * than an origin. The Hub calls an Agent's listener over plain HTTP until its calls move onto the
 * Agent connection (ADR-0053).
 */
export function agentOriginOf(text: string): string | undefined {
  return originOf(text, ['http:', 'https:']);
}

/** An Agent URL an operator gives, which `agentOriginOf` turns into the origin of the Agent's listener. */
export const agentUrlSchema = z
  .string()
  .refine(
    (text) => agentOriginOf(text) !== undefined,
    'Give the Agent URL as its scheme, host, and port only, such as http://node-a.example.com:7421.',
  );
