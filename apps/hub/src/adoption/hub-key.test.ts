import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { rigHost } from '../ssh/rig.js';
import { hubKey } from './hub-key.js';

// The Hub's key pair, made by the real ssh-keygen in a scratch folder.

test('the key pair is made once, in a folder only the Hub can read, and kept after', async () => {
  const folder = join(makeScratchDirectory('hub-key-'), 'ssh');
  const host = rigHost(folder);
  const first = await hubKey(host, folder);
  expect(first.publicKey).toMatch(/^ssh-ed25519 \S+ handspike-hub$/u);
  expect(statSync(folder).mode & 0o777).toBe(0o700);
  expect(statSync(first.keyFile).mode & 0o777).toBe(0o600);
  const again = await hubKey(host, folder);
  expect(again).toEqual(first);
  expect(readFileSync(first.keyFile, 'utf8')).toContain('OPENSSH PRIVATE KEY');
});

test('a pair is present only when both halves are: a lone public half is replaced, a lone private half kept and refused', async () => {
  const lonePublic = join(makeScratchDirectory('hub-key-'), 'ssh');
  const before = await hubKey(rigHost(lonePublic), lonePublic);
  await Bun.file(before.keyFile).delete();
  const made = await hubKey(rigHost(lonePublic), lonePublic);
  expect(made.publicKey).not.toBe(before.publicKey);
  expect(readFileSync(made.keyFile, 'utf8')).toContain('OPENSSH PRIVATE KEY');

  const lonePrivate = join(makeScratchDirectory('hub-key-'), 'ssh');
  const kept = await hubKey(rigHost(lonePrivate), lonePrivate);
  const privateKey = readFileSync(kept.keyFile, 'utf8');
  await Bun.file(`${kept.keyFile}.pub`).delete();
  await expect(hubKey(rigHost(lonePrivate), lonePrivate)).rejects.toThrow(/id_ed25519/u);
  expect(readFileSync(kept.keyFile, 'utf8')).toBe(privateKey);
});
