import { credentialCheck } from '@handspike/api/credential-middleware.js';
import type { CredentialVariables } from '@handspike/api/credential-middleware.js';
import { credentialHash } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { connectionPath, statePath } from '@handspike/api/paths.js';
import { versionCheck } from '@handspike/api/version-middleware.js';
import { hubPolicy, parseParty, versionHeader } from '@handspike/api/version.js';
import { hubConnections } from '@handspike/service/hub-connections.js';
import { issueServingCertificate, makeTrustAnchor } from '@handspike/service/hub-identity.js';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { Hono } from 'hono';

import { proofHubCredential } from './proof-guest.js';

/**
 * A Hub identity for one proof (ADR-0051): a new trust anchor, and a serving certificate it signed
 * for `address`. Only the anchor's certificate goes to the guest.
 */
export async function proofIdentity(address: string, workFolder: string) {
  const anchor = await makeTrustAnchor(runOpenssl);
  const { cert, key } = await issueServingCertificate({
    anchor,
    names: [address],
    run: runOpenssl,
    workFolder,
  });
  return { anchor, tls: { cert, key } };
}

export const proofNode = nodeIdentitySchema.parse('node-a');

type ProofSettings = {
  hostname: string;
  port?: number;
  tls: { readonly cert: string; readonly key: string };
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
  const links = hubConnections({ hubCredential: () => proofHubCredential(agent), version });
  const server = Bun.serve({
    async fetch(request, listener) {
      const response = await app.fetch(request);
      if (response.status !== 204) {
        return response;
      }
      const data = {
        credentialHash: hashes.agent,
        node: proofNode,
        version: parseParty(request.headers.get(versionHeader) ?? '')?.version ?? '',
      };
      return listener.upgrade(request, { data }) ? undefined : new Response(null, { status: 400 });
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
    // Whether the Node's connection is open for calls, so a probe never meets the opening one.
    connected: links.openForCalls,
    port: server.port,
    probe: links.probe,
    stop: async () => server.stop(true),
  };
}
