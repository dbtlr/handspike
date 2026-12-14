import type { Database } from 'bun:sqlite';
import { join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { agentConnections } from './agent-connections.js';
import { openDatabase } from './open.js';

let database: Database;

beforeEach(() => {
  database = openDatabase(join(makeScratchDirectory('hub-agent-connections'), 'hub.db'));
});

afterEach(() => {
  database.close();
});

const nodeA = nodeIdentitySchema.parse('node-a');
const nodeB = nodeIdentitySchema.parse('node-b');
const t = (offsetMs: number): string =>
  new Date(Date.UTC(2026, 11, 14, 12) + offsetMs).toISOString();
const first = '00000000-0000-4000-8000-000000000001';
const second = '00000000-0000-4000-8000-000000000002';

test('a Node is ready only while its latest connection is open and answered the probe', () => {
  const connections = agentConnections(database);
  connections.opened(first, nodeA, t(0));
  expect(connections.readyNodes()).toEqual(new Set());
  connections.ready(first, t(1));
  expect(connections.readyNodes()).toEqual(new Set(['node-a']));
  connections.closed(first, t(2));
  expect(connections.readyNodes()).toEqual(new Set());
});

test('a newer connection that has not answered yet makes the Node not ready', () => {
  const connections = agentConnections(database);
  connections.opened(first, nodeA, t(0));
  connections.ready(first, t(1));
  connections.opened(second, nodeA, t(2));
  expect(connections.readyNodes()).toEqual(new Set());
});

test('a start records every connection as closed', () => {
  const connections = agentConnections(database);
  connections.opened(first, nodeA, t(0));
  connections.ready(first, t(1));
  connections.opened(second, nodeB, t(1));
  connections.closeAll(t(5));
  expect(connections.readyNodes()).toEqual(new Set());
  expect(
    database.query('SELECT connection, closed_at FROM agent_connection ORDER BY opened').all(),
  ).toEqual([
    { closed_at: t(5), connection: first },
    { closed_at: t(5), connection: second },
  ]);
});

test('closing a connection twice keeps the first time', () => {
  const connections = agentConnections(database);
  connections.opened(first, nodeA, t(0));
  connections.closed(first, t(1));
  connections.closed(first, t(2));
  expect(database.query('SELECT closed_at FROM agent_connection').get()).toEqual({
    closed_at: t(1),
  });
});
