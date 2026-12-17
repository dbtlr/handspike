import { join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { accessRoute, checkAccessPins, recordAccessRoute } from './access-routes.js';
import { openDatabase } from './open.js';
import { sshRoutes } from './ssh-routes.js';

const a = nodeIdentitySchema.parse('node-a');
const b = nodeIdentitySchema.parse('node-b');
const route = {
  address: 'node-a.example.com',
  administrator: 'operator',
  agent_state: '~/state',
  host_keys: ['ssh-ed25519 AAAA'],
  managed_account: 'user',
  port: 22,
};

test('an approved access route binds one machine to one Node and never becomes a reinstall route', () => {
  const db = openDatabase(join(makeScratchDirectory('access-pins'), 'hub.db'));
  try {
    checkAccessPins(db, a, route);
    expect(accessRoute(db, a)).toBeUndefined();
    recordAccessRoute(db, a, route);
    expect(accessRoute(db, a)).toEqual(route);
    expect(sshRoutes(db).get(a)).toBeUndefined();
    expect(() => recordAccessRoute(db, a, { ...route, administrator: 'different' })).toThrow();
    expect(() => checkAccessPins(db, a, { ...route, port: 2222 })).toThrow();
    expect(() => checkAccessPins(db, a, { ...route, host_keys: ['ssh-ed25519 BBBB'] })).toThrow();
    expect(() => checkAccessPins(db, b, { ...route, address: 'alias.example.com' })).toThrow();
    expect(() => checkAccessPins(db, b, { ...route, host_keys: ['ssh-ed25519 BBBB'] })).toThrow();
  } finally {
    db.close();
  }
});
