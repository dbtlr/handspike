import { expect, test } from 'vite-plus/test';

import { parseHostKeys } from './guest.ts';

test('parseHostKeys keeps type and key, and drops comments and blank lines', () => {
  const text = 'ssh-ed25519 AAAA1 root@guest\n\n# note\necdsa-sha2-nistp256 AAAA2\n';
  expect(parseHostKeys(text)).toEqual(['ssh-ed25519 AAAA1', 'ecdsa-sha2-nistp256 AAAA2']);
});

test('parseHostKeys drops DSA keys, which OpenSSH no longer offers', () => {
  expect(parseHostKeys('ssh-dss AAAA0\nssh-ed25519 AAAA1\n')).toEqual(['ssh-ed25519 AAAA1']);
});
