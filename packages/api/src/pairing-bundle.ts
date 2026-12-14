import { z } from 'zod';

import { credentialHashSchema, credentialSchema, hubOriginSchema } from './credential.js';
import { nodeIdentitySchema } from './identity.js';

// The pairing bundle of ADR-0042: the part of a Node's three credentials the Hub hands the Node when
// it pairs it. The Hub's `node pair` writes it to standard output, and the Agent's `pair` reads it
// from standard input, never from an argument, so it never shows in a process list. The two run at
// one version, so the bundle grows only by adding fields, and a reader ignores a field it does not
// know. The Hub credential itself never leaves the Hub: the bundle carries only its hash.

/** The bundle as it travels, as JSON with snake_case keys. */
export const pairingBundleSchema = z.object({
  /** The Agent's credential, which it presents to the Hub. */
  agent_credential: credentialSchema('agent'),
  /** The CLI's credential, which the CLI on the Node presents to the Hub. */
  cli_credential: credentialSchema('cli'),
  /** The SHA-256 of the Hub's credential for this Agent, which the Agent checks it against. */
  hub_credential_sha256: credentialHashSchema,
  /** The Hub's origin, the only place the Agent and the CLI send their credentials. */
  hub_origin: hubOriginSchema,
  /** The Node's identity. */
  node: nodeIdentitySchema,
});

export type PairingBundleJson = z.input<typeof pairingBundleSchema>;

/** The bundle as a program holds it. */
export type PairingBundle = {
  readonly node: z.infer<typeof nodeIdentitySchema>;
  readonly hubOrigin: string;
  readonly agentCredential: string;
  readonly cliCredential: string;
  readonly hubCredentialSha256: z.infer<typeof credentialHashSchema>;
};

/** The bundle as it travels, from what a program holds. */
export function writePairingBundle(bundle: PairingBundle): PairingBundleJson {
  return {
    agent_credential: bundle.agentCredential,
    cli_credential: bundle.cliCredential,
    hub_credential_sha256: bundle.hubCredentialSha256,
    hub_origin: bundle.hubOrigin,
    node: bundle.node,
  };
}

/**
 * Reads a bundle from the text of standard input. A text that is not a JSON object, or whose field
 * is missing or not valid, gives one sentence naming the field, never its value, since a value may
 * be a credential.
 */
export function readPairingBundle(
  text: string,
): { readonly bundle: PairingBundle } | { readonly problem: string } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { problem: 'The pairing bundle on standard input is not a JSON object.' };
  }
  const parsed = pairingBundleSchema.safeParse(value);
  if (!parsed.success) {
    const field = String(parsed.error.issues[0]?.path[0] ?? 'field');
    return { problem: `The pairing bundle on standard input has no valid ${field}.` };
  }
  const { data } = parsed;
  return {
    bundle: {
      agentCredential: data.agent_credential,
      cliCredential: data.cli_credential,
      hubCredentialSha256: data.hub_credential_sha256,
      hubOrigin: data.hub_origin,
      node: data.node,
    },
  };
}
