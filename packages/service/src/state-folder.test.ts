import { expect, test } from 'vite-plus/test';

import {
  agentStateFolder,
  agentStateUnderHome,
  defaultStateFolder,
  NoStateFolderError,
} from './state-folder.js';

const agent = { folder: 'handspike-agent', option: '--state' };

test('the state folder is under XDG_STATE_HOME when it is set', () => {
  expect(
    defaultStateFolder(
      { HOME: '/home/user', XDG_STATE_HOME: '/state' },
      { folder: 'handspike-hub', option: '--database' },
    ),
  ).toBe('/state/handspike-hub');
});

test('the state folder falls back to HOME/.local/state', () => {
  expect(defaultStateFolder({ HOME: '/home/user' }, agent)).toBe(
    '/home/user/.local/state/handspike-agent',
  );
  expect(defaultStateFolder({ HOME: '/home/user', XDG_STATE_HOME: '' }, agent)).toBe(
    '/home/user/.local/state/handspike-agent',
  );
  expect(defaultStateFolder({ HOME: '/home/user', XDG_STATE_HOME: 'relative/state' }, agent)).toBe(
    '/home/user/.local/state/handspike-agent',
  );
});

test('with neither variable usable, it fails naming both and the option that names a folder', () => {
  expect(() => defaultStateFolder({}, agent)).toThrow(NoStateFolderError);
  expect(() => defaultStateFolder({ HOME: 'home', XDG_STATE_HOME: '' }, agent)).toThrow(
    /XDG_STATE_HOME and HOME.*Set one of them, or pass --state\./,
  );
});

test('with no option to name a folder instead, the failure asks only for one of the variables', () => {
  expect(() => defaultStateFolder({}, { folder: 'handspike' })).toThrow(
    /XDG_STATE_HOME and HOME are both unset or not absolute paths\. Set one of them\.$/,
  );
});

test('the Agent’s state folder under a home is where defaultStateFolder puts it without XDG_STATE_HOME', () => {
  expect(defaultStateFolder({ HOME: '/home/user' }, { folder: agentStateFolder })).toBe(
    `/home/user/${agentStateUnderHome}`,
  );
  expect(agentStateUnderHome).toBe('.local/state/handspike-agent/state');
});
