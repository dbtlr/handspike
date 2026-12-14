import { expect, test } from 'vite-plus/test';

import { credentialHash, newCredential } from './credential.js';
import { canonicalJson } from './json.js';
import {
  approvalProof,
  newPairingCode,
  pairingCodeDigest,
  pairingRequestAnswerSchema,
  pairingRequestSchema,
  pairingSignature,
  readPairingCode,
  sameSignature,
} from './pairing.js';

// HMAC-SHA256 through Web Crypto, independent of the module under test.
async function hmac(key: Uint8Array<ArrayBuffer>, text: string): Promise<string> {
  const imported = await crypto.subtle.importKey(
    'raw',
    key,
    { hash: 'SHA-256', name: 'HMAC' },
    false,
    ['sign'],
  );
  return Buffer.from(
    await crypto.subtle.sign('HMAC', imported, new TextEncoder().encode(text)),
  ).toString('hex');
}

const one = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);

const signed = {
  agentCredentialSha256: credentialHash(newCredential('agent')),
  anchorSha256: 'a'.repeat(64),
  cliCredentialSha256: credentialHash(newCredential('cli')),
  node: 'node-a',
} as const;

test('a new code is four groups of four characters of Crockford base 32, and no two are alike', () => {
  const codes = Array.from({ length: 50 }, () => newPairingCode());
  for (const code of codes) {
    expect(code).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){3}[0-9A-HJKMNP-TV-Z]{4}$/u);
  }
  expect(new Set(codes).size).toBe(50);
});

test('a code reads the same in any case, with or without hyphens and spaces', () => {
  const code = newPairingCode();
  expect(readPairingCode(code)).toBe(code);
  expect(readPairingCode(code.toLowerCase())).toBe(code);
  expect(readPairingCode(code.replaceAll('-', ''))).toBe(code);
  expect(readPairingCode(` ${code.replaceAll('-', ' ')} `)).toBe(code);
});

test('a code reads I and L as 1 and O as 0', () => {
  expect(readPairingCode('ILO0-ilo0-1111-0000')).toBe('1100-1100-1111-0000');
});

test.each([
  ['too short', 'K7QM-D2XP-0A9R-TNC'],
  ['too long', 'K7QM-D2XP-0A9R-TNCH-0'],
  ['a letter outside the alphabet', 'K7QM-D2XP-0A9R-TNCU'],
  ['a symbol', 'K7QM-D2XP-0A9R-TNC!'],
  ['empty', ''],
])('a code that is %s does not read', (_why, text) => {
  expect(readPairingCode(text)).toBeUndefined();
});

test('the signature is the HMAC-SHA256, keyed by the 10 bytes of the code, of the canonical object', async () => {
  // The first code of the alphabet's first two symbols: 0000-0000-0000-0001 is the number 1.
  const code = readPairingCode('0000-0000-0000-0001');
  expect(code).toBeDefined();
  const expected = await hmac(
    one,
    canonicalJson({
      agent_credential_sha256: signed.agentCredentialSha256,
      anchor_sha256: signed.anchorSha256,
      cli_credential_sha256: signed.cliCredentialSha256,
      node: 'node-a',
      purpose: 'handspike-pairing-request-1',
    }),
  );
  expect(pairingSignature(code!, signed)).toBe(expected);
});

test.each([
  ['another anchor', { anchorSha256: 'b'.repeat(64) }],
  ['another Node identity', { node: 'node-b' }],
  ['another Agent credential', { agentCredentialSha256: signed.cliCredentialSha256 }],
  ['another CLI credential', { cliCredentialSha256: signed.agentCredentialSha256 }],
])('the signature changes with %s', (_what, change) => {
  const code = newPairingCode();
  expect(pairingSignature(code, { ...signed, ...change })).not.toBe(pairingSignature(code, signed));
});

test('another code makes another signature, another proof and another digest', () => {
  const [first, second] = [newPairingCode(), newPairingCode()];
  const signature = pairingSignature(first, signed);
  const approved = { hubCredentialSha256: credentialHash(newCredential('hub')), signature };
  expect(pairingSignature(second, signed)).not.toBe(signature);
  expect(approvalProof(second, approved)).not.toBe(approvalProof(first, approved));
  expect(pairingCodeDigest(second)).not.toBe(pairingCodeDigest(first));
});

test('the proof is the HMAC-SHA256 of the approval object, and is never the signature', async () => {
  const code = readPairingCode('0000-0000-0000-0001')!;
  const signature = pairingSignature(code, signed);
  const hubCredentialSha256 = credentialHash(newCredential('hub'));
  const expected = await hmac(
    one,
    canonicalJson({
      hub_credential_sha256: hubCredentialSha256,
      purpose: 'handspike-pairing-approval-1',
      signature,
    }),
  );
  expect(approvalProof(code, { hubCredentialSha256, signature })).toBe(expected);
  expect(expected).not.toBe(signature);
});

test('a digest of a code is 64 hexadecimal digits that do not contain the code', () => {
  const code = newPairingCode();
  expect(pairingCodeDigest(code)).toMatch(/^[0-9a-f]{64}$/u);
  expect(pairingCodeDigest(code)).toBe(pairingCodeDigest(readPairingCode(code.toLowerCase())!));
});

test('two signatures compare equal only when they are the same text', () => {
  const signature = pairingSignature(newPairingCode(), signed);
  expect(sameSignature(signature, signature)).toBe(true);
  expect(sameSignature(signature, pairingSignature(newPairingCode(), signed))).toBe(false);
  expect(sameSignature(signature, signature.slice(1))).toBe(false);
});

test('a pairing request reads its four fields and ignores a field it does not know', () => {
  const signature = pairingSignature(newPairingCode(), signed);
  const body = {
    agent_credential_sha256: signed.agentCredentialSha256,
    cli_credential_sha256: signed.cliCredentialSha256,
    later: true,
    node: 'node-a',
    signature,
  };
  expect(pairingRequestSchema.parse(body)).toEqual({
    agent_credential_sha256: signed.agentCredentialSha256,
    cli_credential_sha256: signed.cliCredentialSha256,
    node: 'node-a',
    signature,
  });
});

test.each([
  ['a credential in place of its hash', { agent_credential_sha256: newCredential('agent') }],
  ['a Node identity that is not one', { node: 'Node-A' }],
  ['a signature that is not 64 hexadecimal digits', { signature: 'abc' }],
])('a pairing request with %s is refused', (_what, change) => {
  const body = {
    agent_credential_sha256: signed.agentCredentialSha256,
    cli_credential_sha256: signed.cliCredentialSha256,
    node: 'node-a',
    signature: pairingSignature(newPairingCode(), signed),
    ...change,
  };
  expect(pairingRequestSchema.safeParse(body).success).toBe(false);
});

test('the answer to a read names one of four states, and an approval carries the hash and the proof', () => {
  const approved = {
    hub_credential_sha256: credentialHash(newCredential('hub')),
    proof: 'c'.repeat(64),
    state: 'approved',
  };
  expect(pairingRequestAnswerSchema.parse(approved)).toEqual(approved);
  expect(
    pairingRequestAnswerSchema.parse({ expires_at: '2026-12-14T00:15:00.000Z', state: 'pending' }),
  ).toEqual({ expires_at: '2026-12-14T00:15:00.000Z', state: 'pending' });
  expect(pairingRequestAnswerSchema.parse({ state: 'refused' })).toEqual({ state: 'refused' });
  expect(pairingRequestAnswerSchema.parse({ state: 'expired' })).toEqual({ state: 'expired' });
  expect(pairingRequestAnswerSchema.safeParse({ state: 'approved' }).success).toBe(false);
  expect(pairingRequestAnswerSchema.safeParse({ state: 'paired' }).success).toBe(false);
});
