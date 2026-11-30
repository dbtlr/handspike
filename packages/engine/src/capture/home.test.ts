import { parse } from 'smol-toml';
import { expect, test } from 'vite-plus/test';

import { homeRelative } from './home.js';

test('the home folder followed by / is written as ~/ in every string, inside lists and tables, keys kept', () => {
  expect(
    homeRelative(
      { '/home/user/k': ['/home/user/a', 'x:/home/user/b'], n: 1, t: true, z: null },
      '/home/user',
    ),
  ).toEqual({ '/home/user/k': ['~/a', 'x:~/b'], n: 1, t: true, z: null });
  // Another folder, one that only starts like the home folder, or the home folder alone is kept.
  expect(homeRelative(['/home/username/a', '/home/user', '/srv/a'], '/home/user')).toEqual([
    '/home/username/a',
    '/home/user',
    '/srv/a',
  ]);
});

test('putting a value in the form twice gives the form once, even when a path repeats the home', () => {
  // Capture puts a provider's data in the form before redacting it, and again for every provider.
  expect(homeRelative('/root/root/x', '/root')).toBe('~/root/x');
  expect(homeRelative(homeRelative('/root/root/x', '/root'), '/root')).toBe('~/root/x');
  const list = homeRelative('a:/root/b:/root/root/c', '/root');
  expect(list).toBe('a:~/b:~/root/c');
  expect(homeRelative(list, '/root')).toBe(list);
});

test('a home folder given with a trailing slash is the same home folder', () => {
  expect(homeRelative('/home/user/a', '/home/user/')).toBe('~/a');
  expect(homeRelative('/home/user/a', '/home/user//')).toBe('~/a');
});

test('a home folder of / followed by / is //, so only // is written as ~/', () => {
  expect(homeRelative(['/a', '/etc/b'], '/')).toEqual(['/a', '/etc/b']);
  expect(homeRelative(['//a', 'https://example.com/a'], '/')).toEqual([
    '~/a',
    'https:~/example.com/a',
  ]);
  expect(homeRelative(homeRelative('//a', '/'), '/')).toBe('~/a');
});

test('a value that is not a string, a list, or a plain table is kept as it is, such as a date', () => {
  const date = new Date('2026-01-01T00:00:00Z');
  expect(homeRelative({ at: date }, '/home/user')).toEqual({ at: date });
  expect((homeRelative({ at: date }, '/home/user') as { at: unknown }).at).toBe(date);
  // A TOML date, as the settings formula's parser gives it, is an object but not a table.
  const toml = parse('at = 2026-01-01T00:00:00Z\n[t]\npath = "/home/user/a"\n');
  const relative = homeRelative(toml, '/home/user') as { at: unknown; t: unknown };
  expect(relative.at).toBe(toml.at);
  expect(relative.t).toEqual({ path: '~/a' });
});
