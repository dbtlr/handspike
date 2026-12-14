import { expect, test } from 'vite-plus/test';

import { newStoreKey, openEntry, sealEntry, UnopenedEntryError } from './seal.js';

const value = 'an ordinary sentence, not shaped like any credential';

test('a sealed entry opens to its value under its own key and name', () => {
  const key = newStoreKey();
  expect(openEntry(key, 'tls-anchor', sealEntry(key, 'tls-anchor', value))).toBe(value);
});

test('a sealed entry holds its value only as ciphertext', () => {
  const sealed = sealEntry(newStoreKey(), 'tls-anchor', value);
  expect(Buffer.from(sealed.sealed).toString('latin1')).not.toContain(value);
  expect(sealed.nonce).toHaveLength(12);
});

test('sealing one value twice gives two nonces and two ciphertexts', () => {
  const key = newStoreKey();
  const first = sealEntry(key, 'tls-anchor', value);
  const second = sealEntry(key, 'tls-anchor', value);
  expect(Buffer.from(first.nonce).equals(second.nonce)).toBe(false);
  expect(Buffer.from(first.sealed).equals(second.sealed)).toBe(false);
});

test('an entry does not open under another name', () => {
  const key = newStoreKey();
  const sealed = sealEntry(key, 'hub-credential/node-a', value);
  expect(() => openEntry(key, 'hub-credential/node-b', sealed)).toThrow(UnopenedEntryError);
});

test('an entry does not open under another key', () => {
  const sealed = sealEntry(newStoreKey(), 'tls-anchor', value);
  expect(() => openEntry(newStoreKey(), 'tls-anchor', sealed)).toThrow(UnopenedEntryError);
});

test('an entry with one changed byte does not open', () => {
  const key = newStoreKey();
  const sealed = sealEntry(key, 'tls-anchor', value);
  for (const index of [0, sealed.sealed.length - 1]) {
    const changed = Uint8Array.from(sealed.sealed);
    changed[index] = (changed[index] ?? 0) ^ 1;
    expect(() => openEntry(key, 'tls-anchor', { nonce: sealed.nonce, sealed: changed })).toThrow(
      UnopenedEntryError,
    );
  }
});

test('an entry cut short of its tag does not open', () => {
  const key = newStoreKey();
  const sealed = sealEntry(key, 'tls-anchor', value);
  expect(() =>
    openEntry(key, 'tls-anchor', { nonce: sealed.nonce, sealed: sealed.sealed.subarray(0, 8) }),
  ).toThrow(UnopenedEntryError);
});

test('the error for an entry that does not open names the entry and no value', () => {
  const key = newStoreKey();
  const sealed = sealEntry(key, 'hub-credential/node-a', value);
  let message = '';
  try {
    openEntry(newStoreKey(), 'hub-credential/node-a', sealed);
  } catch (error) {
    message = String(error);
  }
  expect(message).toContain('hub-credential/node-a');
  expect(message).not.toContain(value);
  expect(message).not.toContain(Buffer.from(key.key).toString('base64url'));
});

test('a new store key is 32 random bytes with its own identity', () => {
  const first = newStoreKey();
  const second = newStoreKey();
  expect(first.key).toHaveLength(32);
  expect(Buffer.from(first.key).equals(second.key)).toBe(false);
  expect(first.id).not.toBe(second.id);
  expect(first.id).toMatch(/^[A-Za-z0-9_-]{22}$/u);
});
