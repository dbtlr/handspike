import { credentialSchema, hubOriginSchema } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { readPairingCode } from '@handspike/api/pairing.js';
import type { PairingCode, PairingSignature } from '@handspike/api/pairing.js';
import { removeFileDurably, writeFileDurably } from '@handspike/service/durable.js';
import { z } from 'zod';

import { isAnchorCertificate } from './credentials.js';
import { readStateJson } from './file-system.js';

// The pairing request file of ADR-0053: `pairing-request.json` in the state folder, mode 0600,
// which `pair` writes before it sends a pairing request and removes once the pairing request is
// finished or ended. It holds what the Agent needs to finish the pairing: the Hub's origin and
// trust anchor, the Node identity, the two credentials the Agent made, the pairing code, the
// pairing request's signature, and when it was made. On this machine the pairing code is written
// here and shown to the operator, and nowhere else. Every write and removal goes through
// `writeFileDurably` or `removeFileDurably`, under the state folder's lock. The file grows only by
// adding keys, and a reader ignores a key it does not know.

/** An unfinished pairing request, as `pair` keeps it. */
export type PairingRequestFile = {
  readonly hubOrigin: string;
  /** The certificate of the Hub's trust anchor `pair` took, as PEM. */
  readonly hubAnchor: string;
  readonly node: NodeIdentity;
  readonly agentCredential: string;
  readonly cliCredential: string;
  readonly code: PairingCode;
  readonly signature: PairingSignature;
  /** When `pair` made the pairing request, by the Agent's clock, as an ISO 8601 instant. */
  readonly createdAt: string;
};

const codeSchema = z.string().transform((text, context) => {
  const code = readPairingCode(text);
  if (code === undefined) {
    context.addIssue({ code: 'custom', message: 'Not a pairing code.' });
    return z.NEVER;
  }
  return code;
});

const storedSchema = z.object({
  agent_credential: credentialSchema('agent'),
  cli_credential: credentialSchema('cli'),
  code: codeSchema,
  created_at: z.iso.datetime(),
  hub_anchor: z.string().refine(isAnchorCertificate, 'Not the certificate of a trust anchor.'),
  hub_origin: hubOriginSchema,
  node: nodeIdentitySchema,
  signature: z.string().regex(/^[0-9a-f]{64}$/u),
});

/**
 * The pairing request the file at `path` holds, or `undefined` when there is none. A file that
 * cannot be read or does not hold a whole pairing request is treated as absent and removed, since
 * nothing can finish its pairing.
 */
export function readPairingRequestFile(
  path: string,
  platform: NodeJS.Platform,
): PairingRequestFile | undefined {
  const read = readStateJson(path);
  if (read.kind === 'missing') {
    return undefined;
  }
  const parsed = read.kind === 'json' ? storedSchema.safeParse(read.value) : undefined;
  if (parsed?.success !== true) {
    removePairingRequestFile(path, platform);
    return undefined;
  }
  const { data } = parsed;
  return {
    agentCredential: data.agent_credential,
    cliCredential: data.cli_credential,
    code: data.code,
    createdAt: data.created_at,
    hubAnchor: data.hub_anchor,
    hubOrigin: data.hub_origin,
    node: data.node,
    signature: data.signature,
  };
}

/** Writes the pairing request whole, mode 0600, replacing any file. Throws when the write fails. */
export function writePairingRequestFile(
  path: string,
  file: PairingRequestFile,
  platform: NodeJS.Platform,
): void {
  const stored = {
    agent_credential: file.agentCredential,
    cli_credential: file.cliCredential,
    code: file.code,
    created_at: file.createdAt,
    hub_anchor: file.hubAnchor,
    hub_origin: file.hubOrigin,
    node: file.node,
    signature: file.signature,
  };
  writeFileDurably(path, `${JSON.stringify(stored, undefined, 2)}\n`, platform);
}

/** Removes the pairing request file, if any. Throws when the removal fails. */
export function removePairingRequestFile(path: string, platform: NodeJS.Platform): void {
  removeFileDurably(path, platform);
}
