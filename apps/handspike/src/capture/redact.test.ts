/// <reference types="bun" />
import { expect, test } from 'bun:test';

import { fingerprint, redactText, redactValue } from './redact.js';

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
