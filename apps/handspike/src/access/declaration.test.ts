import { expect, test } from 'vite-plus/test';

import { declare } from './declaration.js';
import { device } from './testing.js';

const hub = device(1);
const laptop = device(2);
const ssh = {
  accounts: { dev: ['hub', 'laptop'], ops: ['hub'] },
  address: 'node-b.example.com',
  connectAs: 'ops',
  default: 'dev',
};
const node = { account: 'dev', os: 'linux', ssh, tags: [] };
const fleet = { devices: { hub, laptop }, nodes: { 'node-b': node }, recipes: {} };

test('a Node declares its login accounts and the devices approved for each', () => {
  expect(declare(fleet, 'node-b')).toEqual({
    accounts: { dev: { [hub]: 'hub', [laptop]: 'laptop' }, ops: { [hub]: 'hub' } },
    address: 'node-b.example.com',
    connectAs: 'ops',
    default: 'dev',
    os: 'linux',
  });
});

test('a mistake outside the access parts never stops an access command', () => {
  const broken = {
    ...fleet,
    nodes: { ...fleet.nodes, 'node-a': { ssh: 'broken' } },
    recipes: 'broken',
  };
  expect(declare(broken, 'node-b').connectAs).toBe('ops');
});

test.each([
  ['a Node that is not there', { ...fleet, nodes: {} }, /Restore the definition of node-b/u],
  [
    'a Node without its ssh part',
    { ...fleet, nodes: { 'node-b': { ...node, ssh: undefined } } },
    /Restore/u,
  ],
  ['an unknown device', { ...fleet, devices: { hub } }, /laptop/u],
  ['one key under two names', { ...fleet, devices: { hub, laptop: hub } }, /same key/u],
  ['a key with options', { ...fleet, devices: { hub, laptop: `no-pty ${laptop}` } }, /laptop/u],
])('%s is refused', (_, value, message) => {
  expect(() => declare(value, 'node-b')).toThrow(message);
});

test.each([
  ['root as a login account', { accounts: { ...ssh.accounts, root: [] } }],
  ['root as the starting login', { connectAs: 'root' }],
  ['a default outside the accounts', { default: 'other' }],
  ['an unknown field', { port: 22 }],
  ['an address that reads as an option', { address: '-oProxyCommand=x' }],
  ['an address with a login name', { address: 'root@node-b' }],
])('%s is refused', (_, change) => {
  const value = { ...fleet, nodes: { 'node-b': { ...node, ssh: { ...ssh, ...change } } } };
  expect(() => declare(value, 'node-b')).toThrow(/ssh/u);
});
