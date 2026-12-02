import { describe, expect, test } from 'vite-plus/test';

import { SshSettingError } from './errors.js';
import { canonicalIdentity, sshPathValue } from './options.js';

describe('a machine identity', () => {
  test('is a DNS name in lower case, as OpenSSH names it in a known-hosts line', () => {
    expect(canonicalIdentity('node-a.example.com')).toBe('node-a.example.com');
    expect(canonicalIdentity('NODE-A.Example.com')).toBe('node-a.example.com');
    expect(canonicalIdentity('node-a')).toBe('node-a');
    expect(canonicalIdentity('NODE-A')).toBe('node-a');
    expect(canonicalIdentity('1node.example.com')).toBe('1node.example.com');
  });

  test('is an IPv4 address written as four decimal numbers', () => {
    expect(canonicalIdentity('192.0.2.10')).toBe('192.0.2.10');
    expect(canonicalIdentity('0.0.0.0')).toBe('0.0.0.0');
  });

  test('is an IPv6 address written in its shortest lower-case spelling', () => {
    expect(canonicalIdentity('::1')).toBe('::1');
    expect(canonicalIdentity('2001:db8::1')).toBe('2001:db8::1');
    expect(canonicalIdentity('::ffff:192.0.2.10')).toBe('::ffff:192.0.2.10');
  });

  // OpenSSH reads each of these as a name to look up, not an address: the Hub would dial and pin
  // one machine while OpenSSH reaches whatever the name resolves to.
  test.each(['127.1.', '0x', '0X1F', 'node-a.0x7f', 'node-a.1', '1234', 'node-a.example.com.'])(
    'refuses %j, which OpenSSH would look up as a name that can never be told from an address',
    (identity) => {
      expect(() => canonicalIdentity(identity)).toThrow(SshSettingError);
    },
  );

  test.each([
    ['127.1', '127.0.0.1'],
    ['0x7f.1', '127.0.0.1'],
    ['127.000.0.1', '127.0.0.1'],
    ['0:0:0:0:0:0:0:1', '::1'],
    ['2001:DB8::1', '2001:db8::1'],
    ['::FFFF:127.0.0.1', '::ffff:127.0.0.1'],
    ['::ffff:7f00:1', '::ffff:127.0.0.1'],
  ])('refuses the address %j, naming its spelling %j', (identity, spelling) => {
    expect(() => canonicalIdentity(identity)).toThrow(
      new SshSettingError(
        `The machine's identity ${identity} is an address OpenSSH spells another way: write it as ${spelling}.`,
      ),
    );
  });

  test.each([
    '-oProxyCommand=id',
    'node a',
    'node-a:22',
    'user@node-a',
    '',
    '-node-a',
    'node-.example.com',
    'node_a',
    '[::1]',
    'fe80::1%lo0',
    '::7f00:1',
    '256.0.0.1',
    // Letters outside ASCII, two of which a case-insensitive Unicode pattern takes for ASCII ones:
    // the Kelvin sign and a long s.
    'node-\u212a.example',
    'node-\u017f.example',
    'n\u00f6de-a.example',
  ])('refuses %j', (identity) => {
    expect(() => canonicalIdentity(identity)).toThrow(SshSettingError);
  });
});

describe('a path given to ssh', () => {
  test('is quoted, with each % doubled', () => {
    expect(sshPathValue('/hub/state/known_hosts')).toBe('"/hub/state/known_hosts"');
    expect(sshPathValue('/hub/50%/key')).toBe('"/hub/50%%/key"');
  });

  // `$` and `{` apart, so the test does not read as a template string written by mistake.
  const expanded = ['/hub/$', '{USER}/known_hosts'].join('');
  test.each([expanded, 'hub/known_hosts', '/hub/"key"', '/hub/key\n'])(
    'refuses %j, which ssh would read as another file or cannot take',
    (path) => {
      expect(() => sshPathValue(path)).toThrow(SshSettingError);
    },
  );
});
