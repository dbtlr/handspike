import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { credentialSchema, hubOriginSchema } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { z } from 'zod';

import { NoStateFolderError, usable } from './state-folder.js';
import { trustAnchorOf } from './verified-hub.js';

// Pairing writes `credential.json` under the managed account’s home. Older clients must
// still be able to read it, so new fields are optional and readers ignore unknown ones.

/** The file's content. */
export const cliCredentialFileSchema = z.object({
  /** The CLI credential, which the CLI presents to the Hub, and to no other origin. */
  credential: credentialSchema('cli'),
  /**
   * The certificate of the Hub's trust anchor, as PEM, which the Agent took at pairing. The CLI
   * accepts only a Hub certificate that this anchor's key signed.
   */
  hub_anchor: z
    .string()
    .refine((text) => trustAnchorOf(text) !== undefined, 'Not the certificate of a trust anchor.'),
  /** The Hub's origin, the only place the CLI sends its credential. */
  hub_origin: hubOriginSchema,
  /** The Node the credential belongs to. */
  node: nodeIdentitySchema,
});

export type CliCredentialFile = z.infer<typeof cliCredentialFileSchema>;

/**
 * The CLI and Agent must agree on the credential path even when their environments differ.
 * During optional SSH adoption the login shell may never load the operator’s `XDG_STATE_HOME`.
 * Throws `NoStateFolderError` when `HOME` is unset or not an absolute path.
 */
export function defaultCliCredentialPath(
  env: Readonly<Record<string, string | undefined>>,
): string {
  const { HOME: home } = env;
  if (!usable(home)) {
    throw new NoStateFolderError(undefined, true);
  }
  return join(home, '.local', 'state', 'handspike', 'credential.json');
}

/**
 * Reads the file at `path`, or `undefined` when it is missing, cannot be read, is not JSON, or holds
 * no valid credential, trust anchor, HTTPS Hub origin, or Node: each means the CLI is not paired. A
 * file written before the Hub served TLS holds no anchor, so its Node must be paired again.
 */
export function readCliCredentialFile(path: string): CliCredentialFile | undefined {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
  const parsed = cliCredentialFileSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
