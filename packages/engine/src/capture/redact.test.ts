import { expect, test } from 'vite-plus/test';

import { fingerprint, redactString, redactText, redactValue, withoutUserInfo } from './redact.js';

const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';

test('secret-named keys lose their values, other keys keep theirs', () => {
  expect(redactValue({ env: { API_KEY: 'hunter2', REGION: 'us-east-1' } })).toEqual({
    env: { API_KEY: `<redacted ${fingerprint('hunter2')}>`, REGION: 'us-east-1' },
  });
});

test('credential-shaped values are redacted under any key', () => {
  expect(redactValue({ args: ['--auth', token] })).toEqual({
    args: ['--auth', `<redacted ${fingerprint(token)}>`],
  });
});

test('op:// references and variable expansions stay readable', () => {
  expect(redactValue({ GITHUB_TOKEN: 'op://Private/github/token' })).toEqual({
    GITHUB_TOKEN: 'op://Private/github/token',
  });
  expect(redactText('export GITHUB_TOKEN=$(op read op://x/y/z)')).toBe(
    'export GITHUB_TOKEN=$(op read op://x/y/z)',
  );
});

test('shell assignments of secrets are redacted, ordinary ones kept', () => {
  const text =
    'export OPENAI_API_KEY="sk-live"\nexport PATH="$HOME/bin:$PATH"\nDB_PASSWORD=hunter2';
  expect(redactText(text)).toBe(
    `export OPENAI_API_KEY=<redacted ${fingerprint('sk-live')}>\nexport PATH="$HOME/bin:$PATH"\nDB_PASSWORD=<redacted ${fingerprint('hunter2')}>`,
  );
});

test('a token pasted into an alias is redacted', () => {
  expect(redactText(`alias gh-api="curl -H 'Authorization: token ${token}'"`)).not.toContain(token);
});

test('the user and password of an http URL are removed, and nothing else that holds an @', () => {
  expect(withoutUserInfo('https://user:pass@example.com/a.git')).toBe('https://example.com/a.git');
  expect(withoutUserInfo('HTTPS://token@example.com/a.git')).toBe('HTTPS://example.com/a.git');
  // After a `?` or a `#` the host has ended: what follows is not a user, and git connects to
  // the host before it.
  // A backslash does not end the user: git connects to the host after the `@`.
  expect(withoutUserInfo(String.raw`https://to\ken@example.com/a.git`)).toBe(
    'https://example.com/a.git',
  );
  for (const url of [
    'https://other.example?@example.com/a.git',
    'https://other.example#@example.com/a.git',
    'https://example.com/a@b.git',
    'git@example.com:a/b.git',
    'ssh://git@example.com/a/b.git',
  ]) {
    expect(withoutUserInfo(url), url).toBe(url);
  }
});

test('a password that holds a raw @ is removed whole: the user info ends at the last @ before the host', () => {
  expect(withoutUserInfo('https://u:p@ss@example.com/a.git')).toBe('https://example.com/a.git');
  expect(withoutUserInfo('https://u:p@ss@@example.com/a.git?x=@y')).toBe(
    'https://example.com/a.git?x=@y',
  );
});

test('a URL that starts with whitespace, as git keeps a remote added with one, still loses its user info', () => {
  expect(withoutUserInfo(' https://user:pass@example.com/a.git')).toBe(
    ' https://example.com/a.git',
  );
  expect(withoutUserInfo('\thttps://token@example.com/a.git')).toBe('\thttps://example.com/a.git');
});

test.each(['agent', 'hub', 'cli'])(
  'a handspike %s credential is redacted wherever it appears',
  (kind) => {
    // A credential's shape (ADR-0042): its prefix, then 43 base64url characters.
    const credential = `hs_${kind}_abcdefghijABCDEFGHIJ0123456789-_abcdefghijk`;
    expect(redactString(`alias hub='curl -H "Authorization: Bearer ${credential}"'`)).toBe(
      `alias hub='curl -H "Authorization: Bearer <redacted ${fingerprint(credential)}>"'`,
    );
    expect(redactValue({ note: credential })).toEqual({
      note: `<redacted ${fingerprint(credential)}>`,
    });
  },
);

test.each([
  ['after an escaped line break', (credential: string) => `{"motd":"paired\\n${credential}"}`],
  ['after a percent-encoded space', (credential: string) => `Bearer%20${credential}`],
  ['after a word', (credential: string) => `HUB_TOKEN_${credential}`],
  ['before a suffix', (credential: string) => `${credential}-old`],
  ['before an underscore', (credential: string) => `${credential}_backup`],
])('a handspike credential is redacted %s', (_where, write) => {
  const credential = 'hs_cli_abcdefghijABCDEFGHIJ0123456789-_abcdefghijk';
  expect(redactString(write(credential))).not.toContain(credential);
});

test('text that only starts like a handspike credential stays readable', () => {
  expect(redactString('hs_agent_short')).toBe('hs_agent_short');
  expect(redactString('hs_node_abcdefghijABCDEFGHIJ0123456789-_abcdefghijk')).toBe(
    'hs_node_abcdefghijABCDEFGHIJ0123456789-_abcdefghijk',
  );
});
