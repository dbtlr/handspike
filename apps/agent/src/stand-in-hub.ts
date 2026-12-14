import { connectionPath } from '@handspike/api/paths.js';
import { issueServingCertificate, makeTrustAnchor } from '@handspike/service/hub-identity.js';
import type { TrustAnchor } from '@handspike/service/hub-identity.js';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';

// Test support: a stand-in for the Hub that serves real TLS on the loopback under a trust anchor
// made by the real openssl (ADR-0051), so the Agent verifies it as it verifies a real Hub. Nothing
// the Agent runs imports this module.

let shared: Promise<TrustAnchor> | undefined;

/** A trust anchor made once for the whole test file, since openssl takes a moment. */
export async function testAnchor(): Promise<TrustAnchor> {
  shared ??= makeTrustAnchor(runOpenssl);
  return shared;
}

/** A new trust anchor of its own, for a test that needs a second Hub identity. */
export async function otherAnchor(): Promise<TrustAnchor> {
  return makeTrustAnchor(runOpenssl);
}

/** A stand-in Hub listening on the loopback over TLS. */
export type StandInHub = {
  /** `https://127.0.0.1:<port>`. */
  readonly origin: string;
  /** The certificate of the anchor that signed the serving certificate, as PEM. */
  readonly anchor: string;
  /** The Agent connections the stand-in accepted, and how many of them have closed. */
  readonly connections: { opened: number; closed: number };
  readonly stop: () => Promise<void>;
};

/**
 * Serves `handle` over TLS with a serving certificate for `127.0.0.1` that `anchor` signed, on
 * `port` when given. When `acceptConnections` is set, an upgrade on the Agent connection's path is
 * accepted whatever it presents, and counted.
 */
export async function serveStandInHub({
  acceptConnections = false,
  anchor,
  handle,
  port = 0,
}: {
  readonly acceptConnections?: boolean;
  readonly anchor?: TrustAnchor;
  readonly handle: (request: Request) => Response | Promise<Response>;
  readonly port?: number;
}): Promise<StandInHub> {
  const signer = anchor ?? (await testAnchor());
  const serving = await issueServingCertificate({
    anchor: signer,
    names: ['127.0.0.1'],
    run: runOpenssl,
    workFolder: makeScratchDirectory('stand-in-hub'),
  });
  const connections = { closed: 0, opened: 0 };
  const server = Bun.serve({
    fetch: async (request, listener) => {
      if (acceptConnections && new URL(request.url).pathname === connectionPath) {
        return listener.upgrade(request, { data: undefined })
          ? undefined
          : new Response(null, { status: 400 });
      }
      return handle(request);
    },
    hostname: '127.0.0.1',
    port,
    tls: { cert: serving.cert, key: serving.key },
    websocket: {
      close: () => {
        connections.closed += 1;
      },
      message: () => {},
      open: () => {
        connections.opened += 1;
      },
    },
  });
  return {
    anchor: signer.certificate,
    connections,
    origin: `https://127.0.0.1:${String(server.port)}`,
    stop: async () => server.stop(true),
  };
}
