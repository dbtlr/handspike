import { expect, test } from 'vite-plus/test';

import {
  authorizationHeader,
  bearerToken,
  credentialHash,
  credentialHashSchema,
  hubOriginSchema,
  newCredential,
  parseCredential,
  sameHash,
  unauthenticated,
} from './credential.js';

// 43 characters of base64url: a credential's random part.
const random43 = 'abcdefghijABCDEFGHIJ0123456789-_abcdefghijk';

test.each(['agent', 'hub', 'cli'] as const)(
  'a new %s credential is its prefix and 43 base64url characters, and parses as its kind',
  (kind) => {
    const credential = newCredential(kind);
    expect(credential).toMatch(new RegExp(`^hs_${kind}_[A-Za-z0-9_-]{43}$`, 'u'));
    expect(parseCredential(credential)).toBe(kind);
  },
);

test('two new credentials differ', () => {
  expect(newCredential('agent')).not.toBe(newCredential('agent'));
});

test.each([
  ['', 'empty'],
  [`hs_node_${random43}`, 'an unknown kind'],
  [`HS_AGENT_${random43}`, 'upper case prefix'],
  [`hs_agent_${random43.slice(1)}`, '42 characters'],
  [`hs_agent_${random43}a`, '44 characters'],
  [`hs_agent_${random43.slice(1)}=`, 'padding'],
  [`hs_agent_${random43.slice(1)}+`, 'a standard base64 character'],
  [`hs_agent_${random43}\n`, 'a trailing newline'],
  [` hs_agent_${random43}`, 'a leading space'],
])('%j does not parse: %s', (text) => {
  expect(parseCredential(text)).toBeUndefined();
});

test('the hash is the SHA-256 of the credential in lower-case hexadecimal', () => {
  // sha256("hs_cli_" + random43), computed independently with shasum -a 256.
  const hash = credentialHash(`hs_cli_${random43}`);
  expect(hash).toBe('153a13a0b8fe62c633ea0d63140e20991cc0d5ed4ab5ebeb564964721857548d');
  expect(credentialHashSchema.safeParse(hash).success).toBe(true);
});

test('sameHash compares two hashes, and refuses one of another length', () => {
  const hash = credentialHash(newCredential('hub'));
  expect(sameHash(hash, hash)).toBe(true);
  expect(sameHash(hash, credentialHash(newCredential('hub')))).toBe(false);
  expect(sameHash(hash, hash.slice(0, 63))).toBe(false);
});

test.each(['', 'A'.repeat(64), 'a'.repeat(63), 'g'.repeat(64)])(
  'the hash schema refuses %j',
  (text) => {
    expect(credentialHashSchema.safeParse(text).success).toBe(false);
  },
);

test.each([
  ['Bearer abc', 'abc'],
  ['bearer abc', 'abc'],
  ['BEARER abc', 'abc'],
])('bearerToken reads %j', (header, token) => {
  expect(bearerToken(header)).toBe(token);
});

test.each<[string | undefined, string]>([
  [undefined, 'missing'],
  ['', 'empty'],
  ['Bearer', 'no token'],
  ['Bearer ', 'an empty token'],
  ['Bearer  abc', 'two spaces'],
  ['Bearer abc def', 'two tokens'],
  ['Bearer abc ', 'a trailing space'],
  ['Basic abc', 'another scheme'],
  ['Bearerabc', 'no space'],
  ['Bearer\tabc', 'a tab'],
  ['Basic bearer abc', 'bearer as the second word'],
  ['xBearer abc', 'a scheme that only ends in Bearer'],
])('bearerToken refuses %j: %s', (header) => {
  expect(bearerToken(header)).toBeUndefined();
});

test('authorizationHeader writes the Bearer form bearerToken reads', () => {
  const credential = newCredential('cli');
  expect(authorizationHeader(credential)).toBe(`Bearer ${credential}`);
  expect(bearerToken(authorizationHeader(credential))).toBe(credential);
});

test('the refusal is 401, WWW-Authenticate Bearer, and exactly {"code":"unauthenticated"}', async () => {
  const response = unauthenticated();
  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toBe('Bearer');
  expect(response.headers.get('content-type')).toContain('application/json');
  expect(await response.text()).toBe('{"code":"unauthenticated"}');
});

test.each(['https://hub.example.com', 'https://hub.example.com:7420', 'https://127.0.0.1:7420'])(
  'the Hub origin schema accepts %s',
  (origin) => {
    expect(hubOriginSchema.safeParse(origin).success).toBe(true);
  },
);

test.each([
  'hub.example.com',
  'http://127.0.0.1:7420',
  'http://hub.example.com:7420',
  'ftp://hub.example.com',
  'http://hub.example.com/',
  'http://hub.example.com/api',
  'http://hub.example.com?a=1',
  'http://hub.example.com#a',
  'http://user:pass@hub.example.com',
  'http://Hub.example.com',
  'http://hub.example.com:80',
  '',
])('the Hub origin schema refuses %j', (origin) => {
  expect(hubOriginSchema.safeParse(origin).success).toBe(false);
});
