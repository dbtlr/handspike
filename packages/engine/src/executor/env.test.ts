import { expect, test } from 'vite-plus/test';

import { commandEnv } from './env.js';

test('PATH is ~/.local/bin, then the account PATH without its entries that do not start with /', () => {
  expect(commandEnv({ PATH: '.:bin:/usr/bin::./x:/bin:~/bin' }, '/h').PATH).toBe(
    '/h/.local/bin:/usr/bin:/bin',
  );
});

test('a PATH the run sets replaces the account PATH, after ~/.local/bin and without relative entries', () => {
  const env = commandEnv({ PATH: '/usr/bin' }, '/h', { PATH: 'rel:/opt/bin:', X: '1' });
  expect(env).toEqual({ HOME: '/h', PATH: '/h/.local/bin:/opt/bin', X: '1' });
});

test('~/.local/bin appears once, first', () => {
  expect(commandEnv({ PATH: '/usr/bin:/h/.local/bin:/bin' }, '/h').PATH).toBe(
    '/h/.local/bin:/usr/bin:/bin',
  );
});

test('HOME is the home given, not the account HOME as found', () => {
  expect(commandEnv({ HOME: '/h/', PATH: '/bin' }, '/h').HOME).toBe('/h');
  expect(commandEnv({ PATH: '/bin' }, '/h').HOME).toBe('/h');
});

test('a home of / gives /.local/bin', () => {
  expect(commandEnv({ PATH: '/bin' }, '/').PATH).toBe('/.local/bin:/bin');
});

test('a HOME the run sets is the one the program sees', () => {
  expect(commandEnv({ HOME: '/h', PATH: '/bin' }, '/h', { HOME: '/elsewhere' }).HOME).toBe(
    '/elsewhere',
  );
});

test('a home that holds a colon is not put on PATH, where it would read as two entries', () => {
  expect(commandEnv({ PATH: '/bin' }, '/h/a:b').PATH).toBe('/bin');
});

test('a PATH with no entry left names no folder, so the working folder is never searched', () => {
  expect(commandEnv({ PATH: 'bin:.' }, '/h/a:b').PATH).toBe('/dev/null');
  expect(commandEnv({}, '/h/a:b').PATH).toBe('/dev/null');
});
