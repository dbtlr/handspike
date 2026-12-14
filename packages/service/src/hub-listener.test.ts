import { X509Certificate } from 'node:crypto';
import { connect } from 'node:tls';

import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import {
  issueServingCertificate,
  makeTrustAnchor,
  renewalDays,
  servingDays,
} from './hub-identity.js';
import type { ServingCertificate } from './hub-identity.js';
import { serveFreshCertificate } from './hub-listener.js';
import { verifiedHub } from './verified-hub.js';

// A Hub listener that replaces itself before its certificate runs short, on real TLS listeners.

const day = 24 * 60 * 60 * 1000;

// The certificate a listener on `port` presents, read from a real handshake.
async function presented(port: number): Promise<string> {
  const seen = Promise.withResolvers<string>();
  const socket = connect({ host: '127.0.0.1', port, rejectUnauthorized: false }, () => {
    seen.resolve(new X509Certificate(socket.getPeerCertificate().raw).toString());
    socket.destroy();
  });
  socket.on('error', (error) => seen.reject(error));
  return seen.promise;
}

async function fixture() {
  const anchor = await makeTrustAnchor(runOpenssl);
  const workFolder = makeScratchDirectory('hub-listener');
  const issued: ServingCertificate[] = [];
  let failing = false;
  const clock = { now: new Date() };
  const warnings: string[] = [];
  const kept = await serveFreshCertificate({
    issue: async () => {
      if (failing) {
        throw new Error('openssl is gone');
      }
      const serving = await issueServingCertificate({
        anchor,
        names: ['127.0.0.1'],
        run: runOpenssl,
        workFolder,
      });
      issued.push(serving);
      return serving;
    },
    listen: (tls, port) => {
      const server = Bun.serve({
        fetch: () => new Response('hub'),
        hostname: '127.0.0.1',
        port: port ?? 0,
        tls,
      });
      return { port: server.port ?? 0, stop: async () => server.stop(true) };
    },
    now: () => clock.now,
    warn: (message) => warnings.push(message),
  });
  onTestFinished(() => kept.stop());
  const peer = verifiedHub(`https://127.0.0.1:${kept.port}`, anchor.certificate);
  return {
    clock,
    fail: () => {
      failing = true;
    },
    issued,
    kept,
    reach: async () => (await peer.fetch(peer.origin, {})).text(),
    warnings,
  };
}

test('the listener serves a certificate the anchor signed', async () => {
  const { issued, kept, reach } = await fixture();
  await expect(reach()).resolves.toBe('hub');
  expect(await presented(kept.port)).toBe(issued[0]?.cert);
});

test('a certificate with 30 days or more left stays in place', async () => {
  const { clock, issued, kept } = await fixture();
  clock.now = new Date(Date.now() + (servingDays - renewalDays - 1) * day);
  await expect(kept.renewIfDue()).resolves.toBe(false);
  expect(issued).toHaveLength(1);
  expect(await presented(kept.port)).toBe(issued[0]?.cert);
});

test('with less than 30 days left the Hub issues another and replaces its listener on the same port', async () => {
  const { clock, issued, kept, reach } = await fixture();
  const { port } = kept;
  clock.now = new Date(Date.now() + (servingDays - renewalDays + 1) * day);
  await expect(kept.renewIfDue()).resolves.toBe(true);
  expect(issued).toHaveLength(2);
  expect(kept.port).toBe(port);
  expect(await presented(port)).toBe(issued[1]?.cert);
  expect(issued[1]?.cert).not.toBe(issued[0]?.cert);
  await expect(reach()).resolves.toBe('hub');
});

test('two renewals asked for at once issue one certificate', async () => {
  const { clock, issued, kept } = await fixture();
  clock.now = new Date(Date.now() + (servingDays - renewalDays + 1) * day);
  await Promise.all([kept.renewIfDue(), kept.renewIfDue()]);
  expect(issued).toHaveLength(2);
});

test('a renewal that fails keeps the listener it has, and warns', async () => {
  const { clock, fail, issued, kept, reach, warnings } = await fixture();
  clock.now = new Date(Date.now() + (servingDays - renewalDays + 1) * day);
  fail();
  await expect(kept.renewIfDue()).resolves.toBe(false);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain('serving certificate');
  expect(await presented(kept.port)).toBe(issued[0]?.cert);
  await expect(reach()).resolves.toBe('hub');
});

test('stopping ends the listener', async () => {
  const { kept, reach } = await fixture();
  await kept.stop();
  await expect(reach()).rejects.toThrow();
});

// The order of a renewal and a stop, on listeners that only count, so a test can hold one open.
async function counted() {
  const open = new Set<number>();
  const certificates: string[] = [];
  let opened = 0;
  let failNextListen = false;
  let releaseStop: (() => void) | undefined;
  const clock = { now: new Date() };
  const warnings: string[] = [];
  const kept = await serveFreshCertificate({
    issue: async () => ({
      cert: `certificate ${certificates.length + 1}`,
      expiresAt: new Date(clock.now.getTime() + servingDays * day),
      key: 'key',
    }),
    listen: (tls) => {
      if (failNextListen) {
        failNextListen = false;
        throw new Error('the port is taken');
      }
      opened += 1;
      const id = opened;
      open.add(id);
      certificates.push(tls.cert);
      return {
        port: 7420,
        stop: async () => {
          if (releaseStop === undefined && holdStops) {
            await new Promise<void>((resolve) => {
              releaseStop = resolve;
            });
          }
          open.delete(id);
        },
      };
    },
    now: () => clock.now,
    warn: (message) => warnings.push(message),
  });
  let holdStops = false;
  return {
    certificates,
    due: () => {
      clock.now = new Date(clock.now.getTime() + (servingDays - renewalDays + 1) * day);
    },
    failNextListen: () => {
      failNextListen = true;
    },
    holdNextStop: () => {
      holdStops = true;
    },
    kept,
    open,
    releaseStop: () => {
      holdStops = false;
      releaseStop?.();
    },
    warnings,
  };
}

test('a stop that arrives while a renewal closes the old listener leaves no listener open', async () => {
  const { due, holdNextStop, kept, open, releaseStop } = await counted();
  due();
  holdNextStop();
  const renewing = kept.renewIfDue();
  // Let the renewal issue its certificate and start closing the old listener, which is held.
  await new Promise((resolve) => setTimeout(resolve, 10));
  const stopping = kept.stop();
  releaseStop();
  await Promise.all([renewing, stopping]);
  expect(open.size).toBe(0);
});

test('a new listener that cannot open leaves the Hub serving the certificate it had, and warns', async () => {
  const { certificates, due, failNextListen, kept, open, warnings } = await counted();
  due();
  failNextListen();
  await expect(kept.renewIfDue()).resolves.toBe(false);
  expect(open.size).toBe(1);
  expect(certificates.at(-1)).toBe(certificates[0]);
  expect(warnings).toHaveLength(1);
  // The next check tries again, and replaces the listener.
  await expect(kept.renewIfDue()).resolves.toBe(true);
  expect(open.size).toBe(1);
  expect(certificates.at(-1)).not.toBe(certificates[0]);
  await kept.stop();
  expect(open.size).toBe(0);
});
