import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { issueServingCertificate, makeTrustAnchor } from './hub-identity.js';
import type { RunOpenssl, TrustAnchor } from './hub-identity.js';
import { verifiedHub } from './verified-hub.js';

// A caller that was given the Hub's trust anchor, against real TLS listeners on the loopback.

const openssl: RunOpenssl = runOpenssl;

async function listen(anchor: TrustAnchor, names: readonly string[], now = new Date()) {
  const workFolder = makeScratchDirectory('verified-hub');
  const serving = await issueServingCertificate({ anchor, names, now, run: openssl, workFolder });
  const server = Bun.serve({
    fetch: () => new Response('hub'),
    hostname: '127.0.0.1',
    port: 0,
    tls: { cert: serving.cert, key: serving.key },
  });
  onTestFinished(() => server.stop(true));
  return { cert: serving.cert, origin: `https://127.0.0.1:${server.port}`, server };
}

const answer = async (peer: ReturnType<typeof verifiedHub>): Promise<string> =>
  (await peer.fetch(peer.origin, {})).text();

test('a caller whose clock is behind the clock of the Hub accepts a new certificate', async () => {
  const anchor = await makeTrustAnchor(openssl);
  const hub = await listen(anchor, ['127.0.0.1'], new Date(Date.now() + 33_000));
  expect(await answer(verifiedHub(hub.origin, anchor.certificate))).toBe('hub');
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
  expect(() => verifiedHub(hub.origin, hub.cert)).toThrow(/authority/u);
});

test('only an HTTPS origin can be verified, and only that origin is called', async () => {
  const anchor = await makeTrustAnchor(openssl);
  const hub = await listen(anchor, ['127.0.0.1']);
  expect(() => verifiedHub(hub.origin.replace('https:', 'http:'), anchor.certificate)).toThrow(
    /HTTPS/u,
  );
  const peer = verifiedHub(hub.origin, anchor.certificate);
  expect(() => peer.fetch('https://127.0.0.1:1/', {})).toThrow(/origin/u);
});
