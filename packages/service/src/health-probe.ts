import type { PeerCertificate } from 'node:tls';

import { healthAnswerSchema } from '@handspike/api/health.js';
import type { HealthAnswer } from '@handspike/api/health.js';
import { healthPath } from '@handspike/api/paths.js';
import { escapeControlCharacters } from '@loomcli/core';
import type { ServiceDetail } from '@loomcli/plugins/service';

import { parseListen } from './listen.js';
import { verifiedHub } from './verified-hub.js';

// A wildcard address cannot be called; its loopback is the same program.
function healthUrl(listen: string, scheme: 'http' | 'https'): string {
  const { hostname, port } = parseListen(listen);
  const loopbacks: Record<string, string> = { '0.0.0.0': '127.0.0.1', '::': '::1' };
  const callable = loopbacks[hostname] ?? hostname;
  const authority = callable.includes(':') ? `[${callable}]` : callable;
  return `${scheme}://${authority}:${port}${healthPath}`;
}

/** How the probe verifies a program that serves only TLS, as the Hub does (ADR-0053). */
export type ProbeTls = {
  /** The certificate of the program's trust anchor, as PEM. */
  readonly anchor: string;
  /** A name its serving certificate carries, which the certificate is checked against. */
  readonly name: string;
};

// The TLS settings of a caller that trusts only `tls.anchor` and expects a certificate for
// `tls.name`, whatever address it calls: the probe reaches a wildcard listener at its loopback,
// which the certificate need not name. The anchor's checks are `verifiedHub`'s own.
function anchoredTls(tls: ProbeTls, port: string) {
  const name = tls.name.includes(':') ? `[${tls.name}]` : tls.name;
  // `URL` writes the origin as `verifiedHub` takes it, without the port when it is 443.
  const verified = verifiedHub(new URL(`https://${name}:${port}`).origin, tls.anchor).tls;
  const check = verified.checkServerIdentity;
  return {
    ...verified,
    checkServerIdentity: (_called: string, peer: PeerCertificate) =>
      check === undefined ? new Error('No identity check.') : check(tls.name, peer),
  };
}

/** The most of a health answer the probe reads; a health answer is a few dozen bytes. */
const answerLimit = 65_536;

// Reads the body as JSON, refusing one past `answerLimit` without reading the rest, so whatever
// answers at the address cannot make the status process hold an endless body.
async function readBoundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (reader === undefined) {
    throw new Error('the answer has no body');
  }
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- each chunk depends on the one before it
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    length += value.byteLength;
    if (length > answerLimit) {
      break;
    }
    chunks.push(value);
  }
  if (length > answerLimit) {
    await reader.cancel();
    throw new Error('the answer is longer than 64 KiB');
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

const displayName = (program: HealthAnswer['program']): string =>
  program === 'hub' ? 'Hub' : 'Agent';

/**
 * Asks the program at `listen` for its health, over HTTPS verified by `tls` when given, and
 * reports the answer as a `health` row. It says
 * so when a program other than `program` answers there, and gives the reason when nothing does.
 * The answer's `version` and `cause` are escaped with `escapeControlCharacters`, so whatever
 * answers there cannot add a line to the status it is shown in, and an answer past 64 KiB is no
 * answer, read no further.
 */
export async function probeHealth({
  listen,
  program,
  signal,
  tls,
}: {
  /** The address to ask, as `host:port`. */
  readonly listen: string;
  /** The program that should answer there. */
  readonly program: HealthAnswer['program'];
  readonly signal: AbortSignal;
  /**
   * For a program that serves only TLS: the anchor and serving name it is verified by. The probe
   * then asks over HTTPS alone, never unverified and never over plain HTTP.
   */
  readonly tls?: ProbeTls;
}): Promise<readonly ServiceDetail[]> {
  const name = 'health';
  try {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
    const verified =
      tls === undefined
        ? {}
        : {
            keepalive: false,
            redirect: 'error' as const,
            tls: anchoredTls(tls, String(parseListen(listen).port)),
          };
    const url = healthUrl(listen, tls === undefined ? 'http' : 'https');
    const response = await fetch(url, { ...verified, signal: timeout });
    const answer = healthAnswerSchema.parse(await readBoundedJson(response));
    if (answer.program !== program) {
      return [
        {
          name,
          value: `not the ${displayName(program)}: ${answer.program === 'agent' ? 'an' : 'a'} ${answer.program} answered at that address`,
        },
      ];
    }
    const version = escapeControlCharacters(answer.version);
    return [
      {
        name,
        value:
          answer.status === 'ok'
            ? `ok, ${program} ${version}`
            : `unavailable, ${program} ${version}: ${escapeControlCharacters(answer.cause)}`,
      },
    ];
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return [{ name, value: `no answer: ${reason}` }];
  }
}
