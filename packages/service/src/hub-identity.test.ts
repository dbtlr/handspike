import { X509Certificate } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, test } from 'vite-plus/test';

import {
  isServingName,
  issueServingCertificate,
  makeTrustAnchor,
  needsRenewal,
  OpensslError,
  servingDays,
} from './hub-identity.js';
import type { RunOpenssl } from './hub-identity.js';

// The Hub's trust anchor and serving certificates, made by the real openssl on this machine.

const openssl: RunOpenssl = runOpenssl;

// An openssl that cannot start, and one that prints back what it was given.
const absent: RunOpenssl = async () => ({ code: undefined, stderr: '', stdout: '' });
const echoing: RunOpenssl = async (_args, input) => ({ code: 1, stderr: input, stdout: input });

// What openssl prints when macOS fails its check of /dev/stdin. OpenSSL 3.0 names the reason only in
// the lines after the first.
const unopenedStdin =
  'Could not open file or uri for loading private key from /dev/stdin: Bad file descriptor\n';
const unopenedStdinOf30 = [
  'Could not open file or uri for loading private key from /dev/stdin',
  '00134E0902000000:error:16000069:STORE routines:ossl_store_get0_loader_int:unregistered scheme:crypto/store/store_register.c:237:scheme=file',
  '00134E0902000000:error:80000009:system library:file_open:Bad file descriptor:providers/implementations/storemgmt/file_store.c:267:calling stat(/dev/stdin)',
  '',
].join('\n');

const day = 24 * 60 * 60 * 1000;

// The 20-byte key identifier that follows `label` in a certificate as openssl prints it.
const identifier = (text: string, label: string): string | undefined =>
  new RegExp(`${label}:\\s*(?:keyid:)?([0-9A-F:]{59})`, 'u').exec(text)?.[1];

// A certificate as openssl prints it, for the extensions node:crypto does not expose.
const describe = async (certificate: string): Promise<string> =>
  (await runOpenssl(['x509', '-noout', '-text'], certificate)).stdout;
let workFolder = '';

beforeEach(() => {
  workFolder = makeScratchDirectory('hub-identity');
});

test('a trust anchor is a certificate authority that signs nothing below a serving certificate', async () => {
  const anchor = await makeTrustAnchor(openssl);
  const certificate = new X509Certificate(anchor.certificate);
  expect(certificate.ca).toBe(true);
  expect(certificate.subject).toBe('CN=handspike-hub-anchor');
  expect(certificate.verify(certificate.publicKey)).toBe(true);
  // The DER of basicConstraints with CA true and a path length of 0.
  expect(certificate.raw.includes(Buffer.from('30060101ff020100', 'hex'))).toBe(true);
  expect(anchor.key).toContain('PRIVATE KEY');
  expect(Date.parse(certificate.validTo) - Date.now()).toBeGreaterThan(19 * 365 * day);
});

test('a serving certificate is signed by the anchor for the names it is given', async () => {
  const anchor = await makeTrustAnchor(openssl);
  const serving = await issueServingCertificate({
    anchor,
    names: ['127.0.0.1', '::1', 'hub.example.com'],
    run: openssl,
    workFolder,
  });
  const certificate = new X509Certificate(serving.cert);
  expect(certificate.verify(new X509Certificate(anchor.certificate).publicKey)).toBe(true);
  expect(certificate.ca).toBe(false);
  expect(certificate.subjectAltName).toBe(
    'IP Address:127.0.0.1, IP Address:0:0:0:0:0:0:0:1, DNS:hub.example.com',
  );
  expect(certificate.keyUsage).toEqual(['1.3.6.1.5.5.7.3.1']);
  // The certificate names its anchor by the anchor's key identifier, under every openssl build.
  const anchorText = await describe(anchor.certificate);
  const servingText = await describe(serving.cert);
  expect(identifier(anchorText, 'Subject Key Identifier')).toBeDefined();
  expect(identifier(servingText, 'Authority Key Identifier')).toBe(
    identifier(anchorText, 'Subject Key Identifier'),
  );
  expect(serving.key).toContain('PRIVATE KEY');
  expect(serving.key).not.toBe(anchor.key);
  const life = serving.expiresAt.getTime() - Date.now();
  expect(life).toBeGreaterThan((servingDays - 1) * day);
  expect(life).toBeLessThanOrEqual(servingDays * day);
});

test('a serving certificate is valid from an hour before it is issued', async () => {
  const anchor = await makeTrustAnchor(openssl);
  const now = new Date('2027-03-01T00:30:15.900Z');
  const serving = await issueServingCertificate({
    anchor,
    names: ['127.0.0.1'],
    now,
    run: openssl,
    workFolder,
  });
  const certificate = new X509Certificate(serving.cert);
  expect(new Date(certificate.validFrom).toISOString()).toBe('2027-02-28T23:30:15.000Z');
  expect(new Date(certificate.validTo).toISOString()).toBe('2027-05-30T00:30:15.000Z');
  expect(serving.expiresAt.toISOString()).toBe('2027-05-30T00:30:15.000Z');
});

test.each([
  ['ends', '2049-12-01T00:00:00Z', '2049-11-30T23:00:00.000Z', '2050-03-01T00:00:00.000Z'],
  ['starts', '2050-03-01T00:00:00Z', '2050-02-28T23:00:00.000Z', '2050-05-30T00:00:00.000Z'],
])('a serving certificate that %s after 2049 keeps its century', async (_, now, from, to) => {
  const serving = await issueServingCertificate({
    anchor: await makeTrustAnchor(openssl),
    names: ['127.0.0.1'],
    now: new Date(now),
    run: openssl,
    workFolder,
  });
  const certificate = new X509Certificate(serving.cert);
  expect(new Date(certificate.validFrom).toISOString()).toBe(from);
  expect(new Date(certificate.validTo).toISOString()).toBe(to);
});

test('a serving certificate is issued in a folder with a long and unusual name', async () => {
  // OpenSSL keeps the names of the files of `openssl ca` in a buffer of 256 bytes.
  const folder = join(workFolder, `a $b #c 'd' "e" \\f é;[g]=%h\n${'i'.repeat(200)}`);
  mkdirSync(folder);
  const anchor = await makeTrustAnchor(openssl);
  const serving = await issueServingCertificate({
    anchor,
    names: ['127.0.0.1'],
    run: openssl,
    workFolder: folder,
  });
  expect(new X509Certificate(serving.cert).subject).toBe('CN=handspike-hub');
  expect(readdirSync(folder)).toEqual([]);
});

test('each serving certificate has its own key and serial number', async () => {
  const anchor = await makeTrustAnchor(openssl);
  const issue = () =>
    issueServingCertificate({ anchor, names: ['127.0.0.1'], run: openssl, workFolder });
  const [first, second] = [await issue(), await issue()];
  expect(first.key).not.toBe(second.key);
  expect(new X509Certificate(first.cert).serialNumber).not.toBe(
    new X509Certificate(second.cert).serialNumber,
  );
});

test('the anchor key reaches openssl on standard input, never in an argument or a file', async () => {
  const anchor = await makeTrustAnchor(openssl);
  const calls: (readonly string[])[] = [];
  let filesRead = 0;
  const watching: RunOpenssl = async (args, input, cwd) => {
    calls.push(args);
    const result = await openssl(args, input, cwd);
    for (const entry of readdirSync(workFolder, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) {
        filesRead += 1;
        expect(readFileSync(join(entry.parentPath, entry.name), 'utf8')).not.toContain(
          'PRIVATE KEY',
        );
      }
    }
    return result;
  };
  await issueServingCertificate({ anchor, names: ['127.0.0.1'], run: watching, workFolder });
  expect(calls.flat().join('\n')).not.toContain('PRIVATE KEY');
  // A step that macOS keeps from its standard input runs again, so the number of calls can differ.
  expect(new Set(calls.map(([command]) => command))).toEqual(new Set(['req', 'ca']));
  expect(calls.every((args) => args.includes('/dev/stdin'))).toBe(true);
  expect(filesRead).toBeGreaterThan(0);
});

test('issuing leaves the work folder empty, also when openssl fails', async () => {
  const anchor = await makeTrustAnchor(openssl);
  await issueServingCertificate({ anchor, names: ['127.0.0.1'], run: openssl, workFolder });
  expect(readdirSync(workFolder)).toEqual([]);
  const failing: RunOpenssl = async (args, input, cwd) =>
    args[0] === 'ca' ? { code: 1, stderr: 'no', stdout: '' } : openssl(args, input, cwd);
  await expect(
    issueServingCertificate({ anchor, names: ['127.0.0.1'], run: failing, workFolder }),
  ).rejects.toThrow(OpensslError);
  expect(readdirSync(workFolder)).toEqual([]);
});

test.each([
  ['an empty list', []],
  ['a name with a comma', ['hub.example.com,DNS:other.example.com']],
  ['a name with a line break', ['hub.example.com\nbasicConstraints=CA:TRUE']],
  ['a name with a scheme', ['https://hub.example.com']],
  ['a name in upper case', ['Hub.Example.Com']],
])('issuing for %s is refused before openssl runs', async (_, names) => {
  const anchor = await makeTrustAnchor(openssl);
  let ran = false;
  const never: RunOpenssl = async () => {
    ran = true;
    return { code: 1, stderr: '', stdout: '' };
  };
  await expect(issueServingCertificate({ anchor, names, run: never, workFolder })).rejects.toThrow(
    TypeError,
  );
  expect(ran).toBe(false);
});

test.each([
  ['OpenSSL 3.1 and later', unopenedStdin],
  ['OpenSSL 3.0', unopenedStdinOf30],
])('a call is repeated when macOS keeps %s from opening its standard input', async (_, stderr) => {
  let failures = 0;
  // Each of the three calls fails once before the real openssl runs.
  const failed = new Set<string>();
  const flaky: RunOpenssl = async (args, input, cwd) => {
    const call = args.join(' ');
    if (failed.has(call)) {
      return openssl(args, input, cwd);
    }
    failed.add(call);
    failures += 1;
    return { code: 1, stderr, stdout: '' };
  };
  const anchor = await makeTrustAnchor(flaky);
  const serving = await issueServingCertificate({
    anchor,
    names: ['127.0.0.1'],
    run: flaky,
    workFolder,
  });
  expect(failures).toBe(3);
  expect(
    new X509Certificate(serving.cert).verify(new X509Certificate(anchor.certificate).publicKey),
  ).toBe(true);
});

test.each([
  [
    'it cannot open its standard input',
    { code: 1, stderr: unopenedStdin, stdout: '' },
    5,
    'it could not open its standard input in 5 attempts',
  ],
  [
    'it fails for another reason',
    { code: 3, stderr: 'unknown option -addext', stdout: '' },
    1,
    'it exited with code 3',
  ],
  ['it does not start', { code: undefined, stderr: '', stdout: '' }, 1, 'it did not start'],
  [
    'it prints something else',
    { code: 0, stderr: '', stdout: 'no certificate' },
    1,
    'it printed no certificate',
  ],
])('when %s, the error says so', async (_, result, attempts, reason) => {
  let calls = 0;
  const failing: RunOpenssl = async () => {
    calls += 1;
    return result;
  };
  await expect(makeTrustAnchor(failing)).rejects.toThrow(
    `openssl could not make the Hub's trust anchor: ${reason}.`,
  );
  expect(calls).toBe(attempts);
});

test('an openssl that cannot start or fails is named, and the error holds no key', async () => {
  const error = await makeTrustAnchor(absent).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(OpensslError);
  expect(String(error)).toContain('openssl');
  const leaked = await makeTrustAnchor(echoing).catch((caught: unknown) => caught);
  expect(String(leaked)).not.toContain('PRIVATE KEY');
  expect(String(leaked)).not.toMatch(/[A-Za-z0-9+/]{40}/u);
});

test('a serving certificate needs renewal once less than 30 days are left', () => {
  const expiresAt = new Date('2027-03-31T00:00:00.000Z');
  const serving = { cert: '', expiresAt, key: '' };
  expect(needsRenewal(serving, new Date('2027-02-28T23:59:59.000Z'))).toBe(false);
  expect(needsRenewal(serving, new Date('2027-03-01T00:00:00.000Z'))).toBe(false);
  expect(needsRenewal(serving, new Date('2027-03-01T00:00:00.001Z'))).toBe(true);
  expect(needsRenewal(serving, new Date('2027-04-01T00:00:00.000Z'))).toBe(true);
});

test.each([
  ['hub.example.com', true],
  ['127.0.0.1', true],
  ['::1', true],
  ['Hub.example.com', false],
  ['hub.example.com\nDNS:other', false],
  ['', false],
])('a serving certificate can name %j: %s', (name, named) => {
  expect(isServingName(name)).toBe(named);
});
