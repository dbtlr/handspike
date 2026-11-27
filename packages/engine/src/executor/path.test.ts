import { describe, expect, test } from 'vite-plus/test';

import { resolvePath } from './executor.js';
import { changeablePath, childPath, declaredPath, executorPath } from './path.js';

describe('executorPath', () => {
  test.each([
    ['/a/b', '/a/b'],
    ['/a//b', '/a/b'],
    ['//a', '/a'],
    ['///a', '/a'],
    ['/a/./b', '/a/b'],
    ['/a/b/', '/a/b'],
    ['/a/b//', '/a/b'],
    ['/a/b/.', '/a/b'],
    ['/a/b/./', '/a/b'],
    ['/./a', '/a'],
    ['/', '/'],
    ['//', '/'],
    ['/.', '/'],
    ['/./', '/'],
    // Names the rule passes through unchanged.
    ['/a/line\nbreak', '/a/line\nbreak'],
    ['/a/tab\there', '/a/tab\there'],
    ['/a/-dash', '/a/-dash'],
    ['/a/trailing ', '/a/trailing '],
    ['/a/trailing.', '/a/trailing.'],
    [String.raw`/a/back\slash`, String.raw`/a/back\slash`],
    ['/a/*?[g]', '/a/*?[g]'],
    ['/a/...', '/a/...'],
    ['/a/.hidden', '/a/.hidden'],
    ['/a/..b', '/a/..b'],
    ['/~', '/~'],
  ])('%j gives %j', (path, expected) => {
    expect(executorPath(path)).toBe(expected);
  });

  test.each([
    ['', 'start with /'],
    ['a/b', 'start with /'],
    ['./a', 'start with /'],
    ['../a', 'start with /'],
    ['~', 'start with /'],
    ['~/x', 'start with /'],
    [' /a', 'start with /'],
    ['/a/..', '..'],
    ['/a/../b', '..'],
    ['/..', '..'],
    ['/a/b/../', '..'],
    ['/a/\0b', 'NUL'],
    ['/a/\uD800b', 'Unicode'],
    ['/a/b\uDC00', 'Unicode'],
  ])('%j rejects, saying it must %s', (path, rule) => {
    expect(() => executorPath(path)).toThrow(/^EINVAL: /);
    expect(() => executorPath(path)).toThrow(rule);
  });

  test('a rejection names the path so that odd characters show', () => {
    expect(() => executorPath('/a/\0b')).toThrow(String.raw`"/a/\u0000b"`);
    expect(() => executorPath('a\nb')).toThrow(String.raw`"a\nb"`);
  });

  test('a value that is not a string rejects', () => {
    expect(() => executorPath(undefined as unknown as string)).toThrow(/^EINVAL: /);
  });
});

describe('declaredPath', () => {
  test.each([
    ['~', '~'],
    ['~/', '~'],
    ['~/.', '~'],
    ['~//', '~'],
    ['~/a', '~/a'],
    ['~/a//b/', '~/a/b'],
    ['~/./a/.', '~/a'],
    ['/a//b/', '/a/b'],
    ['/', '/'],
  ])('%j gives %j', (path, expected) => {
    expect(declaredPath(path)).toBe(expected);
  });

  test.each([
    '',
    'a/b',
    './a',
    '~user',
    '~user/a',
    '~a',
    String.raw`~\a`,
    ' ~/a',
    '~/..',
    '~/../x',
    '~/link/../x',
    '~/a/\0',
    '/a/..',
  ])('%j rejects', (path) => {
    expect(() => declaredPath(path)).toThrow(/^EINVAL: /);
  });

  test('a rejection names the path as given', () => {
    expect(() => declaredPath('~/../x')).toThrow('"~/../x"');
  });
});

describe('childPath', () => {
  test.each([
    ['/a', 'b', '/a/b'],
    ['/a/', 'b/c', '/a/b/c'],
    ['/', 'b', '/b'],
    ['~', 'b', '~/b'],
    ['~/', 'b', '~/b'],
    ['~/a', 'b/c', '~/a/b/c'],
    ['/a', '.hidden', '/a/.hidden'],
    ['/a', '...', '/a/...'],
  ])('under %j, %j gives %j', (folder, name, expected) => {
    expect(childPath(folder, name)).toBe(expected);
  });

  test.each([
    ['/a', ''],
    ['/a', '.'],
    ['/a', '..'],
    ['/a', 'b/..'],
    ['/a', '../b'],
    ['/a', 'b/./c'],
    ['/a', 'b//c'],
    ['/a', '/b'],
    ['/a', 'b/'],
    ['/a', '\0'],
    ['/a', '\uD800'],
    ['a', 'b'],
    ['~user', 'b'],
    ['/a/..', 'b'],
  ])('under %j, %j rejects', (folder, name) => {
    expect(() => childPath(folder, name)).toThrow(/^EINVAL: /);
  });
});

describe('changeablePath', () => {
  test.each(['/', '//', '/.', '/./'])('%j, the root, rejects', (path) => {
    expect(() => changeablePath(path)).toThrow(/^EINVAL: .*root/);
  });

  test('any other path goes through the rule', () => {
    expect(changeablePath('/a/b/')).toBe('/a/b');
    expect(() => changeablePath('/a/..')).toThrow(/^EINVAL: /);
    expect(() => changeablePath('a')).toThrow(/^EINVAL: /);
  });
});

describe('resolvePath', () => {
  const executor = { home: '/home/user' };

  test.each([
    ['~', '/home/user'],
    ['~/', '/home/user'],
    ['~/.zshrc', '/home/user/.zshrc'],
    ['~/./a//b/', '/home/user/a/b'],
    ['/etc/x', '/etc/x'],
    ['/etc//x/', '/etc/x'],
  ])('%j resolves to %j', (path, expected) => {
    expect(resolvePath(executor, path)).toBe(expected);
  });

  test.each(['', 'a/b', './a', '../a', '~user/a', '~a', ' ~/a', '~/..', '~/../x', '~/link/../x'])(
    '%j rejects',
    (path) => {
      expect(() => resolvePath(executor, path)).toThrow(/^EINVAL: /);
    },
  );

  test('a home of / resolves ~/a to /a and ~ to /', () => {
    expect(resolvePath({ home: '/' }, '~/a')).toBe('/a');
    expect(resolvePath({ home: '/' }, '~')).toBe('/');
  });

  test('a home given with a trailing slash or a link name is put together as text', () => {
    expect(resolvePath({ home: '/home/user/' }, '~/x')).toBe('/home/user/x');
    expect(resolvePath({ home: '/home/link' }, '~/x')).toBe('/home/link/x');
  });

  test('a home that fails the rule rejects', () => {
    expect(() => resolvePath({ home: '' }, '~/a')).toThrow(/^EINVAL: /);
    expect(() => resolvePath({ home: 'rel' }, '~/a')).toThrow(/^EINVAL: /);
  });
});
