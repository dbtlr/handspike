import { z } from 'zod';

import { credentialHashSchema, sameHash } from './credential.js';
import type { CredentialHash } from './credential.js';
import { nodeIdentitySchema } from './identity.js';
import { canonicalJson } from './json.js';

// The pairing exchange of ADR-0053. An Agent that an operator gave the Hub's origin takes the Hub's
// trust anchor, makes its own credentials and a pairing code, and posts a pairing request that
// holds only the hashes of those credentials and a signature keyed by the code. An operator gives
// the code to the Hub's `node approve`, which approves the one pairing request whose signature the
// code makes, and answers the Agent's read with a proof keyed by the same code. So the signature
// proves the Agent to the Hub, the proof proves the Hub to the Agent, and no credential and no
// code is sent to the Hub's API.

/** How long a pairing request is pending, by the Hub's clock, in milliseconds. */
export const pairingRequestLifetimeMs = 15 * 60 * 1000;

/** How long the Hub keeps a pairing request that expired or was refused, in milliseconds. */
export const endedPairingRequestKeptMs = 24 * 60 * 60 * 1000;

/** The most pending pairing requests the Hub holds for one Node identity. */
export const pendingPairingRequestsForOneNode = 4;

/** The most pending pairing requests the Hub holds in all. */
export const pendingPairingRequestsInAll = 64;

// Crockford's base 32: the digits and the letters without I, L, O and U, which read as other
// symbols or make words.
const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** The bytes of a pairing code: 80 bits, which is 16 symbols of five bits. */
const codeBytes = 10;
const codeSymbols = 16;

const pairingCodeSchema = z
  .string()
  .regex(/^(?:[0-9A-HJKMNP-TV-Z]{4}-){3}[0-9A-HJKMNP-TV-Z]{4}$/u)
  .brand<'PairingCode'>();

/** A pairing code in its written form: four groups of four symbols, such as `K7QM-D2XP-0A9R-TNCH`. */
export type PairingCode = z.infer<typeof pairingCodeSchema>;

// The 10 bytes a written code stands for, most significant symbol first.
function bytesOf(code: PairingCode): Buffer {
  let number = 0n;
  for (const symbol of code.replaceAll('-', '')) {
    number = number * 32n + BigInt(alphabet.indexOf(symbol));
  }
  return Buffer.from(number.toString(16).padStart(codeBytes * 2, '0'), 'hex');
}

// The written form of 16 symbols: groups of four joined by hyphens.
function written(symbols: string): PairingCode {
  return pairingCodeSchema.parse((symbols.match(/.{4}/gu) ?? []).join('-'));
}

/** A new pairing code: 80 random bits, which the Agent makes for one pairing request. */
export function newPairingCode(): PairingCode {
  const random = crypto.getRandomValues(new Uint8Array(codeBytes));
  let number = BigInt(`0x${Buffer.from(random).toString('hex')}`);
  let symbols = '';
  for (let index = 0; index < codeSymbols; index += 1) {
    symbols = alphabet.charAt(Number(number % 32n)) + symbols;
    number /= 32n;
  }
  return written(symbols);
}

/**
 * The code a text names, or `undefined` for text that is not one. Reading ignores case, hyphens
 * and spaces, and takes `I` and `L` as `1` and `O` as `0`, so a code survives being read aloud or
 * typed. The answer never quotes the text, which is a secret while its pairing request is pending.
 */
export function readPairingCode(text: string): PairingCode | undefined {
  const symbols = text
    .toUpperCase()
    .replaceAll(/[\s-]/gu, '')
    .replaceAll(/[IL]/gu, '1')
    .replaceAll('O', '0');
  if (!/^[0-9A-HJKMNP-TV-Z]{16}$/u.test(symbols)) {
    return undefined;
  }
  return written(symbols);
}

/** A signature, a proof or a digest: 64 hexadecimal digits in lower case. */
const hexSchema = z.string().regex(/^[0-9a-f]{64}$/u);

/** A pairing request's signature, by which the Hub keeps it and the Agent reads it. */
export type PairingSignature = string;

// HMAC-SHA256, keyed by the code's 10 bytes, over the canonical JSON of `object`.
function keyed(code: PairingCode, object: Readonly<Record<string, string>>): string {
  return new Bun.CryptoHasher('sha256', bytesOf(code)).update(canonicalJson(object)).digest('hex');
}

/** What a pairing request's signature covers. */
export type SignedPairingRequest = {
  readonly agentCredentialSha256: CredentialHash;
  /** The SHA-256 of the DER form of the anchor certificate the signer holds, see `anchorSha256`. */
  readonly anchorSha256: string;
  readonly cliCredentialSha256: CredentialHash;
  readonly node: string;
};

/**
 * The signature `code` makes for a pairing request. The Agent computes it with the anchor it took,
 * and the Hub with its own anchor, so the two are equal only when whoever made the pairing request
 * held the code and took this Hub's anchor.
 */
export function pairingSignature(
  code: PairingCode,
  request: SignedPairingRequest,
): PairingSignature {
  return keyed(code, {
    agent_credential_sha256: request.agentCredentialSha256,
    anchor_sha256: request.anchorSha256,
    cli_credential_sha256: request.cliCredentialSha256,
    node: request.node,
    purpose: 'handspike-pairing-request-1',
  });
}

/**
 * The proof `code` makes for the approval of the pairing request `signature`, which only a Hub that
 * was given the code can make. The Agent accepts an approval only when this is the proof it carries.
 */
export function approvalProof(
  code: PairingCode,
  approval: { readonly hubCredentialSha256: CredentialHash; readonly signature: PairingSignature },
): string {
  return keyed(code, {
    hub_credential_sha256: approval.hubCredentialSha256,
    purpose: 'handspike-pairing-approval-1',
    signature: approval.signature,
  });
}

/**
 * The digest of a code, which the Hub keeps for each code `node approve` was given, so a code works
 * once. The Hub never stores the code.
 */
export function pairingCodeDigest(code: PairingCode): string {
  return new Bun.CryptoHasher('sha256')
    .update('handspike-pairing-code-1:')
    .update(bytesOf(code))
    .digest('hex');
}

/** Whether two signatures, or two proofs, are equal, compared in constant time. */
export function sameSignature(presented: string, kept: string): boolean {
  return sameHash(presented, kept);
}

/** The SHA-256, in lower-case hexadecimal, of the DER form of a certificate. */
export function sha256OfDer(der: Uint8Array): string {
  return new Bun.CryptoHasher('sha256').update(der).digest('hex');
}

/** The answer to `GET /api/v1/pairing/anchor`: the certificate of the Hub's trust anchor, as PEM. */
export const pairingAnchorAnswerSchema = z.object({ anchor: z.string().min(1) });

export type PairingAnchorAnswer = z.infer<typeof pairingAnchorAnswerSchema>;

/**
 * The body of `POST /api/v1/pairing/requests`, as JSON with snake_case keys. It holds no credential
 * and no code. It grows only by adding fields, and a reader ignores a field it does not know.
 */
export const pairingRequestSchema = z.object({
  /** The SHA-256 of the Agent credential the Agent made. */
  agent_credential_sha256: credentialHashSchema,
  /** The SHA-256 of the CLI credential the Agent made. */
  cli_credential_sha256: credentialHashSchema,
  /** The Node identity the Agent asks to be paired as. */
  node: nodeIdentitySchema,
  /** The signature the pairing code makes for the three fields above and the anchor the Agent took. */
  signature: hexSchema,
});

export type PairingRequest = z.infer<typeof pairingRequestSchema>;

/**
 * The answer to a post or a read of a pairing request. `pending` names when the pairing request
 * expires. `approved` carries the hash of the Hub credential and the proof. `refused` and `expired`
 * end the pairing request.
 */
export const pairingRequestAnswerSchema = z.discriminatedUnion('state', [
  z.object({ expires_at: z.iso.datetime(), state: z.literal('pending') }),
  z.object({
    hub_credential_sha256: credentialHashSchema,
    proof: hexSchema,
    state: z.literal('approved'),
  }),
  z.object({ state: z.literal('refused') }),
  z.object({ state: z.literal('expired') }),
]);

export type PairingRequestAnswer = z.infer<typeof pairingRequestAnswerSchema>;

/** The body of the 404 that answers a read of a signature the Hub does not hold. */
export const noPairingRequestCode = 'no-pairing-request';

/** The body of the 429 that answers a post past either limit on pending pairing requests. */
export const pairingRequestsFullCode = 'pairing-requests-full';
