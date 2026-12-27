import { expect, test } from 'vite-plus/test';

import { addKeys, parsePublicKey, readKeys, removeKeys } from './keys.js';

// Made with `ssh-keygen -t ed25519`. `ssh-keygen -lf` prints the fingerprint.
const hub = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKa2RAvOWV4tNhPchQHn9c8ATuqmSzGbHP5WW2MLADLd';
const hubFingerprint = 'SHA256:FcbdTFgfPO+0qq93248FQJU6GWRb/I1iHYTCWUqBprw';

function blob(type: string, ...fields: Buffer[]) {
  return Buffer.concat(
    [Buffer.from(type), ...fields].map((field) => {
      const size = Buffer.alloc(4);
      size.writeUInt32BE(field.length);
      return Buffer.concat([size, field]);
    }),
  ).toString('base64');
}
const laptop = `ssh-ed25519 ${blob('ssh-ed25519', Buffer.alloc(32, 7))}`;

test('one public key is read with an ignored comment', () => {
  expect(parsePublicKey(`${laptop} someone@example.com`)).toEqual({
    fingerprint: expect.stringMatching(/^SHA256:[A-Za-z0-9+/]{43}$/u),
    id: laptop,
    type: 'ssh-ed25519',
  });
  expect(parsePublicKey(hub)?.fingerprint).toBe(hubFingerprint);
});

test.each([
  ['options', `no-pty ${laptop}`],
  ['a certificate', `ssh-ed25519-cert-v01@openssh.com ${blob('ssh-ed25519-cert-v01@openssh.com')}`],
  ['a private key', '-----BEGIN OPENSSH PRIVATE KEY-----'],
  ['data of another type', `ssh-rsa ${blob('ssh-ed25519', Buffer.alloc(32))}`],
  ['cut-off data', laptop.slice(0, -8)],
  ['data with extra bytes', `ssh-ed25519 ${blob('ssh-ed25519', Buffer.alloc(32))}AAAA`],
  ['two lines', `${laptop}\n${hub}`],
  ['nothing', ''],
])('a declared key with %s is refused', (_, text) => {
  expect(parsePublicKey(text)).toBeNull();
});

const file = [
  '# kept',
  '',
  `${hub} old\t comment`,
  `from="192.0.2.0/24",command="echo \\"a b\\"" ${laptop} limited`,
  `cert-authority ${laptop} authority`,
  'not a key at all',
].join('\n');

test('a key file yields its keys, including limited ones, and what it cannot read', () => {
  expect(
    readKeys(file).map(({ authority, comment, key }) => [key?.id ?? null, authority, comment]),
  ).toEqual([
    [hub, false, 'old\t comment'],
    [laptop, false, 'limited'],
    [laptop, true, 'authority'],
    [null, false, ''],
  ]);
});

test('an option value that mentions an authority does not make a login key one', () => {
  const line = `command="log a,cert-authority,\\"b" ${laptop} limited`;
  expect(readKeys(line).map(({ authority, key }) => [key?.id, authority])).toEqual([
    [laptop, false],
  ]);
  expect(removeKeys(`${line}\n`, new Set([laptop]))).toBe('');
  expect(readKeys(`cert-authority,command="x" ${laptop}`)[0]?.authority).toBe(true);
});

test('adding keeps every byte and starts a new line', () => {
  const odd = '# caf\u00e9 \u00ff\r\nnot a key';
  expect(addKeys(odd, [{ device: 'laptop', id: laptop }])).toBe(
    `${odd}\n${laptop} handspike:laptop\n`,
  );
  expect(addKeys('', [{ device: 'laptop', id: laptop }])).toBe(`${laptop} handspike:laptop\n`);
});

test('removing drops every login line of the key and nothing else', () => {
  const text = `${file}\n${laptop} twice\n`;
  expect(removeKeys(text, new Set([laptop]))).toBe(
    [
      '# kept',
      '',
      `${hub} old\t comment`,
      `cert-authority ${laptop} authority`,
      'not a key at all',
      '',
    ].join('\n'),
  );
});
