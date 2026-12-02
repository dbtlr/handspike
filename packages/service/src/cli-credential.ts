import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { credentialSchema, hubOriginSchema } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { z } from 'zod';

import { defaultStateFolder } from './state-folder.js';

// The CLI's credential file of ADR-0042: `credential.json` in the managed account's `handspike`
// state folder. The Agent's `pair` command writes it, mode 0600, from the pairing bundle, and the CLI
// reads it to send requests to the Hub. Every version reads it, so its form changes only by adding
// fields, and a reader ignores a field it does not know.

/** The file's content. */
export const cliCredentialFileSchema = z.object({
  /** The CLI credential, which the CLI presents to the Hub, and to no other origin. */
  credential: credentialSchema('cli'),
  /** The Hub's origin, the only place the CLI sends its credential. */
  hub_origin: hubOriginSchema,
  /** The Node the credential belongs to. */
  node: nodeIdentitySchema,
});

export type CliCredentialFile = z.infer<typeof cliCredentialFileSchema>;

/**
 * Where the file is: `credential.json` in the `handspike` state folder, under `XDG_STATE_HOME`, else
 * under `HOME/.local/state`. Throws `NoStateFolderError` when neither is usable.
 */
export function defaultCliCredentialPath(
  env: Readonly<Record<string, string | undefined>>,
): string {
  return join(defaultStateFolder(env, { folder: 'handspike' }), 'credential.json');
}

/**
 * Reads the file at `path`, or `undefined` when it is missing, cannot be read, is not JSON, or holds
 * no valid credential, Hub origin, or Node: each means the CLI is not paired.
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
