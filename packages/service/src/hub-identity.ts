import { generateKeyPairSync, randomBytes, X509Certificate } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';

import { EX_UNAVAILABLE, FatalError } from '@loomcli/core';

// The Hub's TLS identity: a trust anchor, which is a certificate authority of the Hub's
// own, and the serving certificates its key signs. Keys are generated here in memory.
// `openssl` makes the certificates, and a private key reaches it only on standard input, so none is
// ever in an argument, where a process list shows it. The Hub persists its own trust anchor.

/** How long a trust anchor is valid. */
export const anchorDays = 7300;

/** How long a serving certificate is valid after it is issued. */
export const servingDays = 90;

const second = 1000;
const day = 24 * 60 * 60 * second;

// How long before its issue a serving certificate is valid. An Agent whose clock is behind the
// Hub's refuses a certificate that is not valid yet by its own clock.
const backdated = 60 * 60 * second;

/** The Hub never serves a certificate with less than this many days left. */
export const renewalDays = 30;

/** The trust anchor: its certificate, which each caller is given, and its private key, both PEM. */
export type TrustAnchor = {
  readonly certificate: string;
  readonly key: string;
};

/** What a listener serves: a certificate the anchor signed, its private key, and when it expires. */
export type ServingCertificate = {
  readonly cert: string;
  readonly key: string;
  readonly expiresAt: Date;
};

/**
 * Runs `openssl` with `args`, writing `input` to its standard input, and answers what it printed.
 * `code` is its exit code, and `undefined` when it did not start.
 */
export type RunOpenssl = (
  args: readonly string[],
  input: string,
) => Promise<{
  readonly code: number | undefined;
  readonly stdout: string;
  readonly stderr: string;
}>;

/**
 * `openssl` could not start, failed, or printed something that is not a certificate. The message
 * names the step and how `openssl` ended, in handspike's own words. It never holds what `openssl`
 * printed, which can quote the key it was given.
 */
export class OpensslError extends FatalError {
  static override readonly code = 'openssl-failed';
  static override readonly exitCode = EX_UNAVAILABLE;

  constructor(step: string, reason: string) {
    super(
      `openssl could not ${step}: ${reason}. Check that openssl is installed and on the Hub's PATH, and that it supports req -addext.`,
    );
    this.name = 'OpensslError';
  }
}

// A new P-256 private key, as PKCS#8 PEM. The curve is named, which Bun's TLS needs.
function newPrivateKey(): string {
  return generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
    format: 'pem',
    type: 'pkcs8',
  });
}

// How often one step is tried when `openssl` cannot open its standard input.
const stdinAttempts = 5;

// Whether `openssl` stopped before it read the key. OpenSSL checks the path /dev/stdin with stat
// before it opens it, and macOS sometimes fails that check while standard input is open, more often
// when several processes make it at once.
function couldNotOpenStdin(stderr: string): boolean {
  return (
    stderr.includes('/dev/stdin: Bad file descriptor') ||
    // OpenSSL 3.0 gives the reason only in its error queue, one error to a line.
    /Bad file descriptor:.*:calling stat\(\/dev\/stdin\)/u.test(stderr)
  );
}

// What `openssl` printed for one step. A step that could not open its standard input is tried again,
// which is safe because each step reads the key before it writes anything.
async function outputOf(
  run: RunOpenssl,
  step: string,
  args: readonly string[],
  key: string,
): Promise<string> {
  for (let attempt = 1; ; attempt += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one attempt after the other.
    const result = await run(args, key);
    if (result.code === 0) {
      return result.stdout;
    }
    if (result.code === undefined) {
      throw new OpensslError(step, 'it did not start');
    }
    if (!couldNotOpenStdin(result.stderr)) {
      throw new OpensslError(step, `it exited with code ${result.code}`);
    }
    if (attempt === stdinAttempts) {
      throw new OpensslError(
        step,
        `it could not open its standard input in ${stdinAttempts} attempts`,
      );
    }
  }
}

// What `openssl` printed, when it is one certificate; otherwise the step failed.
async function certificateFrom(
  run: RunOpenssl,
  step: string,
  args: readonly string[],
  key: string,
): Promise<string> {
  const output = await outputOf(run, step, args, key);
  try {
    return new X509Certificate(output).toString();
  } catch {
    throw new OpensslError(step, 'it printed no certificate');
  }
}

/** Makes a new trust anchor: a key, and a certificate authority's certificate it signs itself. */
export async function makeTrustAnchor(run: RunOpenssl): Promise<TrustAnchor> {
  const key = newPrivateKey();
  const certificate = await certificateFrom(
    run,
    "make the Hub's trust anchor",
    [
      'req',
      '-x509',
      '-new',
      '-key',
      '/dev/stdin',
      '-sha256',
      '-days',
      String(anchorDays),
      '-subj',
      '/CN=handspike-hub-anchor',
      // The anchor signs serving certificates and no further authority.
      '-addext',
      'basicConstraints=critical,CA:TRUE,pathlen:0',
      '-addext',
      'keyUsage=critical,keyCertSign',
      // Named here, because some builds of openssl add the key identifiers by themselves and
      // others do not, and a caller's refusal of another anchor's certificate differs with them.
      '-addext',
      'subjectKeyIdentifier=hash',
    ],
    key,
  );
  return { certificate, key };
}

const dnsName =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u;

/** Whether a serving certificate can name `name`: an IP address, or a DNS name in lower case. */
export function isServingName(name: string): boolean {
  return isIP(name) !== 0 || dnsName.test(name);
}

// The subjectAltName line for `names`. Each is an IP address or a DNS name in lower case, so no
// name can add a line or a second extension to the file `openssl` reads.
function subjectAltName(names: readonly string[]): string {
  if (names.length === 0) {
    throw new TypeError('A serving certificate needs at least one name or address.');
  }
  return names
    .map((name) => {
      if (isIP(name) !== 0) {
        return `IP:${name}`;
      }
      if (isServingName(name)) {
        return `DNS:${name}`;
      }
      throw new TypeError(
        'A serving certificate names only IP addresses and DNS names in lower case.',
      );
    })
    .join(',');
}

// The time `ms` as `openssl ca` takes it, YYMMDDHHMMSSZ, the one form that LibreSSL documents.
function certificateTime(ms: number): string {
  return `${new Date(ms).toISOString().slice(2, 19).replaceAll(/[-:T]/gu, '')}Z`;
}

// `path` as a value in a configuration file of openssl, where `$`, `#` and quotes have a meaning.
function configValue(path: string): string {
  return path.replaceAll(/[^\p{L}\p{N}/._-]/gu, String.raw`\$&`);
}

/**
 * Issues a serving certificate for `names`, the DNS names and IP addresses the Hub is reached at,
 * signed by `anchor`, with a new key. It is valid from an hour before `now` until `servingDays` after
 * it. `openssl` works on files in a new folder in `workFolder`, which hold nothing private and are
 * removed before this returns. Throws `TypeError` for a name that is neither, before
 * `openssl` runs, and `OpensslError` when a step fails.
 */
export async function issueServingCertificate({
  anchor,
  names,
  now = new Date(),
  run,
  workFolder,
}: {
  readonly anchor: TrustAnchor;
  readonly names: readonly string[];
  readonly now?: Date;
  readonly run: RunOpenssl;
  /** A folder only the Hub's account reads, for the public files of one issue. */
  readonly workFolder: string;
}): Promise<ServingCertificate> {
  const altName = subjectAltName(names);
  const key = newPrivateKey();
  const request = await outputOf(
    run,
    "request the Hub's serving certificate",
    ['req', '-new', '-key', '/dev/stdin', '-subj', '/CN=handspike-hub'],
    key,
  );
  const folder = mkdtempSync(join(workFolder, 'issue-'));
  const files = {
    anchor: join(folder, 'anchor.pem'),
    config: join(folder, 'config'),
    database: join(folder, 'database'),
    extensions: join(folder, 'extensions'),
    request: join(folder, 'request.pem'),
    serial: join(folder, 'serial'),
  };
  try {
    writeFileSync(files.request, request, { flag: 'wx', mode: 0o600 });
    writeFileSync(files.anchor, anchor.certificate, { flag: 'wx', mode: 0o600 });
    // `openssl ca` keeps a record of what it issued. Each issue starts an empty one, because the
    // Hub needs none.
    writeFileSync(files.database, '', { flag: 'wx', mode: 0o600 });
    // A positive 127-bit serial number, so no two certificates of one anchor share one.
    const serial = randomBytes(16);
    serial[0] = (serial[0] ?? 0) & 127;
    writeFileSync(files.serial, `${serial.toString('hex')}\n`, { flag: 'wx', mode: 0o600 });
    writeFileSync(
      files.config,
      [
        '[ca]',
        'default_ca=hub',
        '[hub]',
        `database=${configValue(files.database)}`,
        `serial=${configValue(files.serial)}`,
        'policy=subject',
        '[subject]',
        'commonName=supplied',
        '',
      ].join('\n'),
      { flag: 'wx', mode: 0o600 },
    );
    writeFileSync(
      files.extensions,
      [
        'basicConstraints=critical,CA:FALSE',
        'keyUsage=critical,digitalSignature',
        'extendedKeyUsage=serverAuth',
        'subjectKeyIdentifier=hash',
        // The anchor's key identifier, so a certificate names the one anchor that signed it. Every
        // anchor has the same subject, and without this a caller would try another Hub's anchor
        // by name and fail only at the signature.
        'authorityKeyIdentifier=keyid:always',
        `subjectAltName=${altName}`,
        '',
      ].join('\n'),
      { flag: 'wx', mode: 0o600 },
    );
    // Of the commands that sign a request, only `ca` takes a start date in every openssl.
    const cert = await certificateFrom(
      run,
      "sign the Hub's serving certificate",
      [
        'ca',
        '-batch',
        '-notext',
        '-config',
        files.config,
        '-in',
        files.request,
        '-cert',
        files.anchor,
        '-keyfile',
        '/dev/stdin',
        '-outdir',
        folder,
        '-startdate',
        certificateTime(now.getTime() - backdated),
        '-enddate',
        certificateTime(now.getTime() + servingDays * day),
        '-md',
        'sha256',
        '-extfile',
        files.extensions,
      ],
      anchor.key,
    );
    return { cert, expiresAt: new Date(new X509Certificate(cert).validTo), key };
  } finally {
    rmSync(folder, { force: true, recursive: true });
  }
}

/** Whether `serving` has less than `renewalDays` left at `now`, so the Hub must issue another. */
export function needsRenewal(serving: Pick<ServingCertificate, 'expiresAt'>, now: Date): boolean {
  return serving.expiresAt.getTime() - now.getTime() < renewalDays * day;
}
