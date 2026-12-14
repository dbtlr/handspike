import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { credentialSchema, hubOriginSchema } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { z } from 'zod';

import { NoStateFolderError, usable } from './state-folder.js';
import { trustAnchorOf } from './verified-hub.js';

// The CLI's credential file of ADR-0053 and ADR-0046: `credential.json` in `.local/state/handspike`
// under the managed account's home. The Agent's `pair` command writes it, mode 0600, once the Hub
// approved its pairing request, and the CLI reads it to send requests to the Hub. Every version
// reads it, so its form changes only by adding fields, and a reader ignores a field it does not
// know.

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
 * Where the file is: `credential.json` in `HOME/.local/state/handspike`. It ignores
 * `XDG_STATE_HOME` (ADR-0046): pairing runs over SSH in a shell that reads none of the startup
 * files an operator sets it in, so the Agent's `pair` and the CLI would disagree on the place.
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
