import { expect, test } from 'vite-plus/test';

import { aptInventory } from '../../../examples/inventory/recipes/apt.js';
import type { Reader } from '../../../examples/inventory/recipes/apt.js';

const listing = [
  'tool\tarm64\thold ok installed\t1:1.0-1',
  'tool\tamd64\tinstall ok installed\t2',
  'shared\tall\tinstall ok installed\t7',
  'leftover\tall\tdeinstall ok config-files\t3',
  'pending\tarm64\tinstall ok unpacked\t1',
  'broken\tarm64\tinstall reinstreq installed\t4',
].join('\n');

function fixture(records = listing) {
  const calls: string[][] = [];
  const replies = new Map<string, string>([
    ['dpkg', 'arm64'],
    ['dpkg-query', records],
  ]);
  const files = new Map([['/var/lib/dpkg/status', 10]]);
  const reader: Reader = {
    async modified(file) {
      return files.get(file);
    },
    async read(args) {
      calls.push(args);
      return replies.get(args.includes('--no-release-info') ? 'expected' : args[0]!);
    },
  };
  return { calls, files, inventory: aptInventory(reader), replies };
}

test('native and all selections share stable keys while foreign and unfinished records stay visible', async () => {
  const groups = {
    base: { packages: ['tool', 'shared', 'missing'] },
    extra: { packages: ['shared:arm64'] },
  };
  const { rows, coverage } = await fixture().inventory(groups);
  expect(coverage).toBe('complete');
  expect(rows).toHaveLength(8);
  const packages = new Map(rows.map((row) => [row.key, row]));
  expect(packages.get('tool:arm64')).toMatchObject({
    held: true,
    installed: true,
    selected: true,
    version: '1:1.0-1',
  });
  expect(packages.get('tool:amd64')).toMatchObject({ installed: true, selected: false });
  expect(packages.get('shared:arm64')).toMatchObject({ architecture: 'all', selected: true });
  expect(packages.get('leftover:arm64')).toMatchObject({
    installed: false,
    status: 'config-files',
    version: '3',
  });
  expect(packages.get('pending:arm64')).toMatchObject({
    installed: false,
    selected: false,
    status: 'unpacked',
  });
  expect(packages.get('broken:arm64')).toMatchObject({ installed: false, status: 'reinstreq' });
  expect(packages.get('missing:arm64')).toMatchObject({
    installed: false,
    selected: true,
    status: 'missing',
  });
  const absent = await fixture(listing.split('\n')[0]).inventory(groups);
  expect(absent.rows.find((row) => row.key === 'shared:arm64')).toMatchObject({
    status: 'missing',
  });
});

test('a missing status file cannot produce missing selections, even if dpkg-query exits zero', async () => {
  const { files, inventory } = fixture('tool\tarm64\tinstall ok installed\t1');
  files.clear();
  expect(await inventory({ base: { packages: ['other'] } })).toMatchObject({
    coverage: 'partial',
    note: expect.any(String),
    rows: [],
  });
});

test('the recipe rejects invalid group data before running commands', async () => {
  const { calls, inventory } = fixture();
  const names = [
    '--help',
    'tool:any',
    'tool:all',
    'tool:native',
    'ab:',
    'foo bar',
    'name/2',
    'name:amd64:extra',
  ];
  await Promise.all(
    names.map((name) => expect(inventory({ base: { packages: [name] } })).rejects.toThrow()),
  );
  expect(calls).toEqual([]);
});

test('an explicitly selected foreign package does not select a native package of the same name', async () => {
  const { rows } = await fixture().inventory({ base: { packages: ['tool:amd64'] } });
  expect(rows.find((row) => row.key === 'tool:amd64')).toMatchObject({ selected: true });
  expect(rows.find((row) => row.key === 'tool:arm64')).toMatchObject({ selected: false });
});

test('only active targets count, including compressed indexes and missing files', async () => {
  const { inventory, files, replies, calls } = fixture();
  replies.set('expected', '/lists/base\n/lists/updates\n/lists/unfetched');
  replies.set('apt-get', '/lists/base.lz4\n/lists/updates');
  files.set('/lists/base.lz4', Date.parse('2024-01-10T00:00:00Z'));
  files.set('/lists/updates', Date.parse('2025-10-01T00:00:00Z'));
  files.set('/lists/unrelated', 15);
  const result = await inventory({});
  expect(result.rows.find((row) => row.key === 'indexes')).toMatchObject({
    checkedAt: expect.any(String),
    expected: 3,
    newest: '2025-10-01T00:00:00.000Z',
    oldest: '2024-01-10T00:00:00.000Z',
    present: 2,
    status: 'missing',
  });
  expect(JSON.stringify(result)).not.toContain('/lists/');
  expect(calls.find((args) => args.includes('--no-release-info'))).toEqual(
    expect.arrayContaining(['indextargets', 'Created-By: Packages', 'Optional: no']),
  );
  replies.set('expected', '/lists/base\n/lists/updates');
  expect((await inventory({})).rows.find((row) => row.key === 'indexes')).toMatchObject({
    status: 'present',
  });
  replies.set('expected', '');
  expect((await inventory({})).rows.find((row) => row.key === 'indexes')).toMatchObject({
    expected: 0,
    present: 0,
    status: 'missing',
  });
});

const policy = `tool:
  Installed: 1:1.0-1
  Candidate: 1:2.0-1
  Version table:
     1:2.0-1 500
        500 https://example.com/debian stable/main arm64 Packages
 *** 1:1.0-1 100
        100 /var/lib/dpkg/status
tool:amd64:
  Installed: 2
  Candidate: 2
  Version table:
 *** 2 500
        500 https://example.com/debian stable/main amd64 Packages
        100 /var/lib/dpkg/status
shared:
  Installed: 7
  Candidate: 7
  Version table:
 *** 7 100
        100 /var/lib/dpkg/status`;

test('a hold can have an offer, but status alone or incomplete lists never prove currency', async () => {
  const { inventory, files, replies, calls } = fixture();
  replies.set('expected', '/lists/base');
  replies.set('apt-get', '/lists/base');
  replies.set('apt-cache', policy);
  files.set('/lists/base', 10);
  const first = await inventory({});
  const rows = new Map(first.rows.map((row) => [row.key, row]));
  expect(rows.get('tool:arm64')).toMatchObject({
    candidate: '1:2.0-1',
    held: true,
    offer: 'available',
  });
  expect(rows.get('tool:amd64')).toMatchObject({ candidate: '2', offer: 'current' });
  expect(rows.get('shared:arm64')).toMatchObject({ candidate: '7', offer: 'unknown' });
  expect(rows.get('pending:arm64')).toMatchObject({ offer: 'not-applicable' });
  expect(calls).toContainEqual(['dpkg', '--compare-versions', '1:2.0-1', 'gt', '1:1.0-1']);
  expect(JSON.stringify(first)).not.toContain('example.com');
  files.delete('/lists/base');
  const incomplete = await inventory({});
  expect(incomplete.rows.find((row) => row.key === 'tool:arm64')).toMatchObject({
    candidate: '1:2.0-1',
    offer: 'unknown',
  });
  replies.delete('apt-cache');
  const failed = await inventory({});
  expect(failed.coverage).toBe('complete');
  expect(failed.rows.find((row) => row.key === 'tool:arm64')).toMatchObject({
    installed: true,
    offer: 'unknown',
  });
});

test('the worked workspace sends apt groups to Debian service and development Nodes only', async () => {
  const { default: fleet } = await import('../../../examples/inventory/fleet.json');
  const { select } = await import('./fleet.js');
  expect(select(fleet, 'apt').map((t) => [t.node, t.groups])).toEqual([
    ['node-b', { base: { packages: ['curl'] }, development: { packages: ['git'] } }],
    ['node-c', { base: { packages: ['curl'] } }],
  ]);
});

test('a residual hold stays visible even when undeclared and never becomes an upgrade', async () => {
  const { inventory } = fixture('leftover\tall\thold ok config-files\t2');
  const { rows } = await inventory({});
  expect(rows.find((row) => row.key === 'leftover:arm64')).toMatchObject({
    held: true,
    installed: false,
    offer: 'not-applicable',
    selected: false,
    status: 'config-files',
    version: '2',
  });
});

test('a different indexed version cannot turn a status-only candidate into a current offer', async () => {
  const { inventory, files, replies } = fixture('tool\tarm64\tinstall ok installed\t2');
  replies.set('expected', '/lists/main');
  replies.set('apt-get', '/lists/main');
  files.set('/lists/main', 100);
  replies.set(
    'apt-cache',
    `tool:
  Installed: 2
  Candidate: 2
  Version table:
 *** 2 100
        100 /var/lib/dpkg/status
     1 500
        500 https://example.com/debian stable/main arm64 Packages`,
  );
  const { rows } = await inventory({});
  expect(rows.find((row) => row.key === 'tool:arm64')).toMatchObject({
    candidate: '2',
    offer: 'unknown',
  });
});
