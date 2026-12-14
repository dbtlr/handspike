import { credentialCheck } from '@handspike/api/credential-middleware.js';
import type { CredentialVariables } from '@handspike/api/credential-middleware.js';
import { credentialHash } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { connectionPath, statePath } from '@handspike/api/paths.js';
import { versionCheck } from '@handspike/api/version-middleware.js';
import { hubPolicy } from '@handspike/api/version.js';
import { hubConnections } from '@handspike/service/hub-connections.js';
import { Hono } from 'hono';

/** Generate a one-day identity in memory. Only the certificate goes to the guest. */
export function disposableIdentity(address: string) {
  const result = Bun.spawnSync(
    [
      'openssl',
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:P-256',
      // Bun needs a named curve. LibreSSL otherwise encodes explicit parameters.
      '-pkeyopt',
      'ec_param_enc:named_curve',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=rig.invalid',
      '-addext',
      `subjectAltName=IP:${address}`,
      '-keyout',
      // macOS LibreSSL treats '-' as a filename. OpenSSL on Linux writes it to the pipe.
      process.platform === 'darwin' ? '/dev/stdout' : '-',
    ],
    { stderr: 'pipe', stdout: 'pipe' },
  );
  const pem = result.stdout.toString();
  const split = pem.indexOf('-----BEGIN CERTIFICATE-----');
  if (!result.success || split <= 0) {
    throw new Error(
      'Cannot create the disposable Hub identity. Check that openssl supports req -addext.',
    );
  }
  return { cert: pem.slice(split), key: pem.slice(0, split) };
}

export const proofNode = nodeIdentitySchema.parse('node-a');

type ProofSettings = {
  hostname: string;
  port?: number;
  tls: ReturnType<typeof disposableIdentity>;
  version: string;
  agent: string;
  cli: string;
};

export function serveProof({ agent, cli, hostname, port = 0, tls, version }: ProofSettings) {
  const hashes = { agent: credentialHash(agent), cli: credentialHash(cli) };
  const app = new Hono<{ Variables: CredentialVariables<'agent' | 'cli'> }>();
  app.use(
    '*',
    versionCheck(hubPolicy(version)),
    credentialCheck((token, kind) =>
      kind !== 'hub' && credentialHash(token) === hashes[kind] ? kind : undefined,
    ),
  );
  app.get(statePath, (c) =>
    c.get('caller') === 'cli'
      ? c.json({ behind: null, lastReport: null, node: proofNode, providers: [], runs: [] })
      : c.notFound(),
  );
  app.get(connectionPath, (c) => (c.get('caller') === 'agent' ? c.body(null, 204) : c.notFound()));
  const links = hubConnections();
  const server = Bun.serve({
    async fetch(request, listener) {
      const response = await app.fetch(request);
      if (response.status !== 204) {
        return response;
      }
      return listener.upgrade(request, { data: proofNode })
        ? undefined
        : new Response(null, { status: 400 });
    },
    hostname,
    port,
    tls,
    websocket: links.websocket,
  });
  if (server.port === undefined) {
    throw new Error('No Hub port');
  }
  return {
    connected: links.connected,
    port: server.port,
    probe: links.probe,
    stop: async () => server.stop(true),
  };
}
