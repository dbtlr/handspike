import { X509Certificate } from 'node:crypto';

import { sha256OfDer } from '@handspike/api/pairing.js';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { issueServingCertificate, makeTrustAnchor } from './hub-identity.js';
import type { RunOpenssl, TrustAnchor } from './hub-identity.js';
import { anchorSha256, trustAnchorOf, verifiedHub } from './verified-hub.js';

// A caller that was given the Hub's trust anchor, against real TLS listeners on the loopback.

const openssl: RunOpenssl = runOpenssl;

async function listen(anchor: TrustAnchor, names: readonly string[], port = 0) {
  const workFolder = makeScratchDirectory('verified-hub');
  const serving = await issueServingCertificate({ anchor, names, run: openssl, workFolder });
  const server = Bun.serve({
    fetch: () => new Response('hub'),
    hostname: '127.0.0.1',
    port,
    tls: { cert: serving.cert, key: serving.key },
  });
  onTestFinished(() => server.stop(true));
  return { cert: serving.cert, origin: `https://127.0.0.1:${server.port}`, server };
}

const answer = async (peer: ReturnType<typeof verifiedHub>): Promise<string> =>
  (await peer.fetch(peer.origin, {})).text();

test('a caller given the anchor reaches a Hub serving a certificate the anchor signed', async () => {
  const anchor = await makeTrustAnchor(openssl);
  const hub = await listen(anchor, ['127.0.0.1']);
  await expect(answer(verifiedHub(hub.origin, anchor.certificate))).resolves.toBe('hub');
});

test('a new serving certificate of the same anchor needs no new setup', async () => {
  const anchor = await makeTrustAnchor(openssl);
  const first = await listen(anchor, ['127.0.0.1']);
  const peer = verifiedHub(first.origin, anchor.certificate);
  await expect(answer(peer)).resolves.toBe('hub');
  const { port } = first.server;
  await first.server.stop(true);
  const second = await listen(anchor, ['127.0.0.1'], port);
  expect(second.cert).not.toBe(first.cert);
  await expect(answer(peer)).resolves.toBe('hub');
});

test('a Hub serving a certificate of another anchor is refused', async () => {
  const anchor = await makeTrustAnchor(openssl);
  const other = await makeTrustAnchor(openssl);
  const hub = await listen(other, ['127.0.0.1']);
  await expect(answer(verifiedHub(hub.origin, anchor.certificate))).rejects.toThrow();
});

test('a certificate of the anchor that does not name the origin is refused', async () => {
  const anchor = await makeTrustAnchor(openssl);
  const hub = await listen(anchor, ['hub.example.com']);
  await expect(answer(verifiedHub(hub.origin, anchor.certificate))).rejects.toThrow();
});

test('a serving certificate cannot stand in for the anchor', async () => {
  const anchor = await makeTrustAnchor(openssl);
  const hub = await listen(anchor, ['127.0.0.1']);
  expect(() => verifiedHub(hub.origin, hub.cert)).toThrow(/certificate authority/u);
});

test('only an HTTPS origin can be verified, and only that origin is called', async () => {
  const anchor = await makeTrustAnchor(openssl);
  const hub = await listen(anchor, ['127.0.0.1']);
  expect(() => verifiedHub(hub.origin.replace('https:', 'http:'), anchor.certificate)).toThrow(
    /HTTPS/u,
  );
  const peer = verifiedHub(hub.origin, anchor.certificate);
  await expect(peer.fetch('https://127.0.0.1:1/', {})).rejects.toThrow(/origin/u);
});

test('only the certificate of a certificate authority is a trust anchor', async () => {
  const anchor = await makeTrustAnchor(openssl);
  const hub = await listen(anchor, ['127.0.0.1']);
  expect(trustAnchorOf(anchor.certificate)).toBe(
    new X509Certificate(anchor.certificate).toString(),
  );
  expect(trustAnchorOf(hub.cert)).toBeUndefined();
  expect(trustAnchorOf('not a certificate')).toBeUndefined();
});

test("an anchor's SHA-256 is that of its DER form, whatever its PEM's line endings", async () => {
  const anchor = await makeTrustAnchor(openssl);
  const der = new X509Certificate(anchor.certificate).raw;
  expect(anchorSha256(anchor.certificate)).toBe(sha256OfDer(der));
  expect(anchorSha256(anchor.certificate.replaceAll('\n', '\r\n'))).toBe(sha256OfDer(der));
});
