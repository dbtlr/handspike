import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

// Sealing an entry of the Hub's store (ADR-0052): AES-256-GCM under the store key, with a new
// random 96-bit nonce for each write and the entry's name as associated data, so an entry copied to
// another name does not open. `node:crypto` runs the cipher synchronously, which a database
// transaction needs; Web Crypto's is asynchronous.

/** The store key: 32 random bytes, and the identity each entry records for the key that sealed it. */
export type StoreKey = {
  readonly id: string;
  readonly key: Uint8Array;
};

/** An entry's value as the database holds it: the nonce, and the ciphertext with its tag after it. */
export type SealedEntry = {
  readonly nonce: Uint8Array;
  readonly sealed: Uint8Array;
};

const cipher = 'aes-256-gcm';
const keyLength = 32;
const nonceLength = 12;
const tagLength = 16;

/**
 * An entry did not open: its key, its name, or its bytes are not the ones it was sealed with. The
 * message names the entry and never a value, a key, or a ciphertext.
 */
export class UnopenedEntryError extends Error {
  constructor(entry: string) {
    super(
      `The store entry ${entry} does not open with the store key: it was sealed with another key or under another name, or it was changed.`,
    );
    this.name = 'UnopenedEntryError';
  }
}

/** Makes a new store key with a new identity. */
export function newStoreKey(): StoreKey {
  return { id: randomBytes(16).toString('base64url'), key: randomBytes(keyLength) };
}

/** Seals `value` as the entry `name` under `key`, with a nonce no earlier write used. */
export function sealEntry(key: StoreKey, name: string, value: string): SealedEntry {
  const nonce = randomBytes(nonceLength);
  const sealing = createCipheriv(cipher, key.key, nonce, { authTagLength: tagLength });
  sealing.setAAD(Buffer.from(name, 'utf8'));
  const sealed = Buffer.concat([
    sealing.update(value, 'utf8'),
    sealing.final(),
    sealing.getAuthTag(),
  ]);
  return { nonce, sealed };
}

/** The value of the entry `name`. Throws `UnopenedEntryError` when it does not open under `key`. */
export function openEntry(key: StoreKey, name: string, entry: SealedEntry): string {
  if (entry.nonce.length !== nonceLength || entry.sealed.length < tagLength) {
    throw new UnopenedEntryError(name);
  }
  const body = entry.sealed.subarray(0, entry.sealed.length - tagLength);
  try {
    const opening = createDecipheriv(cipher, key.key, entry.nonce, { authTagLength: tagLength });
    opening.setAAD(Buffer.from(name, 'utf8'));
    opening.setAuthTag(entry.sealed.subarray(entry.sealed.length - tagLength));
    return Buffer.concat([opening.update(body), opening.final()]).toString('utf8');
  } catch {
    // The cipher's own error says only that authentication failed; the cause stays out of the
    // message so nothing about the key or the bytes reaches a log.
    throw new UnopenedEntryError(name);
  }
}
