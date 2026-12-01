import { expect, test } from 'vite-plus/test';

import { defaultStateFolder, NoStateFolderError } from './state-folder.js';

test('the state folder is under XDG_STATE_HOME when it is set', () => {
  expect(
    defaultStateFolder({ HOME: '/home/user', XDG_STATE_HOME: '/state' }, 'handspike-hub'),
  ).toBe('/state/handspike-hub');
});

test('the state folder falls back to HOME/.local/state', () => {
  expect(defaultStateFolder({ HOME: '/home/user' }, 'handspike-agent')).toBe(
    '/home/user/.local/state/handspike-agent',
  );
  expect(defaultStateFolder({ HOME: '/home/user', XDG_STATE_HOME: '' }, 'handspike-agent')).toBe(
    '/home/user/.local/state/handspike-agent',
  );
  expect(
    defaultStateFolder({ HOME: '/home/user', XDG_STATE_HOME: 'relative/state' }, 'handspike-agent'),
  ).toBe('/home/user/.local/state/handspike-agent');
});

test('with neither variable usable, it fails naming both and the remedy', () => {
  expect(() => defaultStateFolder({}, 'handspike-hub')).toThrow(NoStateFolderError);
  expect(() => defaultStateFolder({ HOME: 'home', XDG_STATE_HOME: '' }, 'handspike-hub')).toThrow(
    /XDG_STATE_HOME and HOME.*Set one of them/,
  );
});
