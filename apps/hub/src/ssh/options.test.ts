import { describe, expect, test } from 'vite-plus/test';

import { SshSettingError } from './errors.js';
import { canonicalIdentity } from './options.js';

describe('a machine identity', () => {
  test('is a DNS name in lower case, as OpenSSH names it in a known-hosts line', () => {
    expect(canonicalIdentity('node-a.example.com')).toBe('node-a.example.com');
    expect(canonicalIdentity('NODE-A.Example.com')).toBe('node-a.example.com');
    expect(canonicalIdentity('node-a')).toBe('node-a');
  });

  test('is an IPv4 address in its dotted-quad spelling', () => {
    expect(canonicalIdentity('192.0.2.10')).toBe('192.0.2.10');
    expect(canonicalIdentity('127.1')).toBe('127.0.0.1');
    expect(canonicalIdentity('0x7f.1')).toBe('127.0.0.1');
  });

  test('is an IPv6 address in its shortest lower-case spelling', () => {
    expect(canonicalIdentity('::1')).toBe('::1');
    expect(canonicalIdentity('2001:DB8:0:0:0:0:0:1')).toBe('2001:db8::1');
  });

  test.each([
    '-oProxyCommand=id',
    'node a',
    'node-a:22',
    'user@node-a',
    '',
    'node-a.1',
    '[::1]',
    'fe80::1%lo0',
  ])('refuses %j', (identity) => {
    expect(() => canonicalIdentity(identity)).toThrow(SshSettingError);
  });
});
