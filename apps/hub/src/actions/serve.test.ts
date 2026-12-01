import { rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';

import { mockProcess } from '@loomcli/testing';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { hub } from '../application.js';
import { makeScratchDirectory } from '../database/scratch-directory.js';
import {
  defaultDatabasePath,
  InvalidListenError,
  NoStateFolderError,
  parseListen,
} from './serve.js';

let home = '';

beforeEach(() => {
  home = makeScratchDirectory();
});

afterEach(() => {
  rmSync(home, { recursive: true });
});

test('the default database is under XDG_STATE_HOME when it is set', () => {
  expect(defaultDatabasePath({ HOME: '/home/user', XDG_STATE_HOME: '/state' })).toBe(
    '/state/handspike-hub/hub.db',
  );
});

test('the default database falls back to HOME/.local/state', () => {
  expect(defaultDatabasePath({ HOME: '/home/user' })).toBe(
    '/home/user/.local/state/handspike-hub/hub.db',
  );
  expect(defaultDatabasePath({ HOME: '/home/user', XDG_STATE_HOME: '' })).toBe(
    '/home/user/.local/state/handspike-hub/hub.db',
  );
  expect(defaultDatabasePath({ HOME: '/home/user', XDG_STATE_HOME: 'relative/state' })).toBe(
    '/home/user/.local/state/handspike-hub/hub.db',
  );
});

test('with neither variable usable, the default database fails naming both', () => {
  expect(() => defaultDatabasePath({})).toThrow(NoStateFolderError);
  expect(() => defaultDatabasePath({ HOME: 'home', XDG_STATE_HOME: '' })).toThrow(
    /XDG_STATE_HOME and HOME/,
  );
});

test('parseListen reads host:port and bracketed IPv6', () => {
  expect(parseListen('127.0.0.1:7420')).toEqual({ hostname: '127.0.0.1', port: 7420 });
  expect(parseListen('[::1]:80')).toEqual({ hostname: '::1', port: 80 });
  expect(parseListen('localhost:0')).toEqual({ hostname: 'localhost', port: 0 });
  for (const bad of ['7420', 'host', 'host:', ':80', 'host:65536', 'host:port', '::1:80']) {
    expect(() => parseListen(bad), bad).toThrow(InvalidListenError);
  }
});

test('serve with neither XDG_STATE_HOME nor HOME fails with the sentence naming both', async () => {
  const mock = mockProcess({ argv: ['serve', '--listen', '127.0.0.1:0'], env: {} });
  expect(await hub.run({ process: mock })).toBe(78);
  expect(mock.stderr.text).toContain('XDG_STATE_HOME and HOME');
});

test('serve puts the database under HOME, listens, and stops when told to', async () => {
  const mock = mockProcess({
    argv: ['serve', '--listen', '127.0.0.1:0'],
    env: { HOME: home },
  });
  const running = hub.run({ process: mock });
  const database = join(home, '.local', 'state', 'handspike-hub', 'hub.db');
  await expect.poll(() => mock.stderr.text).toContain('Listening on 127.0.0.1:');
  expect(existsSync(database)).toBe(true);

  const port = /Listening on 127\.0\.0\.1:(\d+)/.exec(mock.stderr.text)?.[1];
  const health = await fetch(`http://127.0.0.1:${port}/api/v1/health`);
  expect(health.status).toBe(200);
  expect((await fetch(`http://127.0.0.1:${port}/api/v1/other`)).status).toBe(426);

  mock.signals.raise('SIGTERM');
  expect(await running).toBe(143);
});

test('serve takes the database and the address from the environment', async () => {
  const database = join(home, 'chosen.db');
  const mock = mockProcess({
    argv: ['serve'],
    env: { HANDSPIKE_HUB_DATABASE: database, HANDSPIKE_HUB_LISTEN: '127.0.0.1:0' },
  });
  const running = hub.run({ process: mock });
  await expect.poll(() => mock.stderr.text).toContain('Listening on 127.0.0.1:');
  expect(existsSync(database)).toBe(true);
  mock.signals.raise('SIGTERM');
  await running;
});
