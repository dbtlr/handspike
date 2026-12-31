import { expect, test } from 'vite-plus/test';

import { refreshedIndexes } from '../../../examples/inventory/recipes/apt-native.js';
import type { Reader } from '../../../examples/inventory/recipes/apt-native.js';
import { aptInventory } from '../../../examples/inventory/recipes/apt.js';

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
    ['1:2.0-1 gt 1:1.0-1', ''],
    ['dpkg-query', records],
  ]);
  const files = new Map([['/var/lib/dpkg/status', 10]]);
  const releases = new Map<string, string>();
  const reader: Reader = {
    async modified(file) {
      return files.get(file);
    },
    async read(args) {
      calls.push(args);
      if (args.includes('Optional: yes') && args.includes('Architecture: all')) {
        return replies.get('optional') ?? '';
      }
      if (args[1] === '--compare-versions') {
        return replies.get(args.slice(2).join(' '));
      }
      return replies.get(args.includes('--no-release-info') ? 'expected' : args[0]!);
    },
    async release(file: string) {
      return releases.get(file);
    },
  };
  return { calls, files, inventory: aptInventory(reader), reader, releases, replies };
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
    'tool:linux-any',
    'tool:any-amd64',
    'tool:any-any',
    'tool:gnu-any-any',
    'tool:gnu-any-amd64',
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

test('concrete multi-part architectures and package names containing any remain valid', async () => {
  const { inventory } = fixture();
  const { rows } = await inventory({
    base: {
      packages: [
        'tool:hurd-i386',
        'tool:musl-linux-amd64',
        'libany-moose-perl',
        'libany-moose-perl:amd64',
      ],
    },
  });
  expect(rows.filter((row) => row.selected).map((row) => row.key)).toEqual([
    'tool:hurd-i386',
    'tool:musl-linux-amd64',
    'libany-moose-perl:arm64',
    'libany-moose-perl:amd64',
  ]);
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

test('a phased update stays an available offer, as apt lists it', async () => {
  const { inventory, files, replies } = fixture('tool\tarm64\tinstall ok installed\t1:1.0-1');
  replies.set('expected', '/lists/base');
  replies.set('apt-get', '/lists/base');
  files.set('/lists/base', 10);
  replies.set('apt-cache', policy.replace('1:2.0-1 500', '1:2.0-1 500 (phased 0%)'));
  const { rows } = await inventory({});
  expect(rows.find((row) => row.key === 'tool:arm64')).toMatchObject({
    candidate: '1:2.0-1',
    offer: 'available',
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

test('include holds on absent packages, excluding dependency placeholders from the wildcard listing', async () => {
  const { calls, inventory } = fixture(
    [
      listing,
      'absent\tarm64\thold ok not-installed\t1',
      'unqualified\t\thold ok not-installed\t',
      'virtual\t\tunknown ok not-installed\t',
      'other\t\tunknown ok not-installed\t',
    ].join('\n'),
  );
  const { coverage, rows } = await inventory({
    base: { packages: ['absent', 'virtual', 'unqualified'] },
  });
  expect(calls.find((args) => args[0] === 'dpkg-query')).toContain('*');
  expect(coverage).toBe('complete');
  const packages = new Map(rows.map((row) => [row.key, row]));
  for (const name of ['absent', 'unqualified']) {
    expect(packages.get(`${name}:arm64`)).toMatchObject({
      held: true,
      installed: false,
      selected: true,
      status: 'not-installed',
    });
  }
  expect(packages.get('virtual:arm64')).toMatchObject({ held: false, status: 'missing' });
  expect(packages.has('other:arm64')).toBe(false);
});

function suite(component: string, architecture: string) {
  const f = fixture();
  const path = '/lists/example_dists_stable_';
  const actual = `${path}main_binary-arm64_Packages`;
  const name = `${component}/binary-${architecture}/Packages`;
  f.replies.set(
    'expected',
    `${actual}\tmain/binary-arm64/Packages\tarm64\n${path}${name.replaceAll('/', '_')}\t${name}\t${
      architecture
    }`,
  );
  f.replies.set('apt-get', actual);
  f.replies.set('apt-cache', policy);
  f.files.set(actual, 10);
  return { ...f, name, path };
}

test('a Release-listed empty component does not suppress offers from the main index', async () => {
  const { inventory, releases, path, name } = suite('non-free-firmware', 'arm64');
  const read = async () => (await inventory({})).rows;
  expect((await read()).find((r) => r.key === 'indexes')).toMatchObject({ status: 'missing' });
  releases.set(
    `${path}InRelease`,
    `Architectures: arm64\nSHA256:\n ${'a'.repeat(64)} 30 ${name}\n`,
  );
  expect((await read()).find((r) => r.key === 'indexes')).toMatchObject({ status: 'missing' });
  releases.set(`${path}InRelease`, `Architectures: arm64\nSHA256:\n ${'b'.repeat(64)} 0 ${name}\n`);
  const rows = await read();
  expect(rows.find((r) => r.key === 'indexes')).toMatchObject({
    expected: 1,
    present: 1,
    status: 'present',
  });
  expect(rows.find((r) => r.key === 'tool:arm64')).toMatchObject({ offer: 'available' });
});

test('omit a foreign target only when the source excludes that architecture', async () => {
  const { inventory, releases, path } = suite('main', 'i386');
  releases.set(`${path}Release`, 'Architectures: arm64 i386\n');
  expect((await inventory({})).rows.find((r) => r.key === 'indexes')).toMatchObject({
    status: 'missing',
  });
  releases.set(`${path}Release`, 'Architectures: arm64\n');
  const { rows } = await inventory({});
  expect(rows.find((r) => r.key === 'indexes')).toMatchObject({
    expected: 1,
    present: 1,
    status: 'present',
  });
  expect(rows.find((r) => r.key === 'tool:arm64')).toMatchObject({ offer: 'available' });
});

test('Debian equality needs an indexed candidate and a successful comparison', async () => {
  const { inventory, files, replies } = fixture('tool\tarm64\tinstall ok installed\t1.01');
  replies.set('expected', '/lists/main');
  replies.set('apt-get', '/lists/main');
  files.set('/lists/main', 10);
  replies.set(
    'apt-cache',
    `tool:
  Installed: 1.1
  Candidate: 1.1
  Version table:
 *** 1.1 500
        500 https://example.com/debian stable/main arm64 Packages
        100 /var/lib/dpkg/status`,
  );
  const read = async () => (await inventory({})).rows.find((row) => row.key === 'tool:arm64');
  expect(await read()).toMatchObject({ offer: 'unknown' });
  replies.set('1.1 eq 1.01', '');
  expect(await read()).toMatchObject({ candidate: '1.1', offer: 'current', version: '1.01' });
  files.delete('/lists/main');
  expect(await read()).toMatchObject({ offer: 'unknown' });
});

test('every apt read disables both writable binary caches', async () => {
  const { calls, inventory } = fixture();
  await inventory({});
  for (const program of ['apt-get', 'apt-cache']) {
    const commands = calls.filter((args) => args[0] === program);
    expect(commands.length).toBeGreaterThan(0);
    for (const args of commands) {
      expect(args.join(' ')).toContain('-o Dir::Cache::pkgcache=');
      expect(args.join(' ')).toContain('-o Dir::Cache::srcpkgcache=');
    }
  }
});

test('an omitted component index needs positive Release evidence before it can be skipped', async () => {
  const { inventory, releases, path, name } = suite('contrib', 'arm64');
  const arch = 'Architectures: arm64\n';
  const components = 'Components: main updates/contrib\n';
  const sums = `SHA256:\n ${'a'.repeat(64)} 24 main/binary-arm64/Packages\n`;
  const read = async (text: string) => {
    releases.set(`${path}Release`, text);
    return (await inventory({})).rows.find((row) => row.key === 'indexes');
  };
  const missing = { expected: 2, present: 1, status: 'missing' };
  expect(await read(arch + components)).toMatchObject(missing);
  expect(await read(components + sums)).toMatchObject(missing);
  expect(await read(`${arch}Components: main\n${sums}`)).toMatchObject(missing);
  expect(
    await read(`${arch + components}SHA256:\n abc 13 main/binary-arm64/Packages\n`),
  ).toMatchObject(missing);
  expect(await read(`${arch + components + sums} ${'b'.repeat(64)} 18 ${name}.xz\n`)).toMatchObject(
    missing,
  );
  expect(await read(arch + components + sums)).toMatchObject({
    expected: 1,
    present: 1,
    status: 'present',
  });
});

test('a separate binary-all index affects both completeness and the observed date range', async () => {
  const { replies, inventory, files, releases } = fixture();
  const prefix = '/lists/example_dists_stable_';
  const native = `${prefix}main_binary-arm64_Packages`;
  const shared = `${prefix}main_binary-all_Packages`;
  replies.set('expected', `${native}\tmain/binary-arm64/Packages\tarm64`);
  replies.set('optional', `${shared}\tmain/binary-all/Packages\tall`);
  replies.set('apt-get', native);
  replies.set('apt-cache', policy);
  files.set(native, Date.parse('2026-01-01T00:00:00Z'));
  const read = async (text: string) => {
    releases.set(`${prefix}InRelease`, text);
    return (await inventory({})).rows.find((row) => row.key === 'indexes');
  };
  const main = 'Architectures: arm64 all\nComponents: main\n';
  const sums = `SHA256:\n ${'a'.repeat(64)} 24 main/binary-all/Packages\n`;
  const inline = { expected: 1, present: 1, status: 'present' };
  expect(await read('')).toMatchObject(inline);
  expect(await read(main)).toMatchObject(inline);
  expect(await read(`Architectures: arm64\n${sums}`)).toMatchObject(inline);
  expect(await read(`${main}No-Support-for-Architecture-all: Packages\n${sums}`)).toMatchObject(
    inline,
  );
  expect(await read(main + sums)).toMatchObject({ expected: 2, present: 1, status: 'missing' });
  expect((await inventory({})).rows.find((row) => row.key === 'tool:arm64')).toMatchObject({
    offer: 'unknown',
  });
  replies.set('apt-get', `${native}\n${shared}.lz4`);
  files.set(`${shared}.lz4`, Date.parse('2024-12-01T00:00:00Z'));
  const both = { expected: 2, oldest: '2024-12-01T00:00:00.000Z', present: 2, status: 'present' };
  expect(await read(main + sums)).toMatchObject(both);
  expect(await read(`Architectures: arm64\n${sums}`)).toMatchObject(both);
});

test('Release field names ignore case while component names and checksum paths keep it', async () => {
  const { inventory, path, releases, name } = suite('contrib', 'arm64');
  const read = async (text: string) => {
    releases.set(`${path}Release`, text);
    return (await inventory({})).rows.find((row) => row.key === 'indexes')?.status;
  };
  const header = 'Architectures: arm64\ncomponents: main contrib\n';
  const sums = `sha512:\n ${'a'.repeat(128)} 20 main/binary-arm64/Packages\n`;
  expect(await read(header + sums)).toBe('present');
  expect(await read(header.replace('contrib', 'Contrib') + sums)).toBe('missing');
  expect(await read(`${header + sums} ${'b'.repeat(128)} 32 ${name}\n`)).toBe('missing');
  expect(await read(`${header + sums} ${'b'.repeat(128)} 32 ${name.toLowerCase()}\n`)).toBe(
    'present',
  );
});

test('mixed-case Release fields retain the exact binary-all architecture and opt-out values', async () => {
  const { inventory, replies, releases, files } = fixture();
  const prefix = '/lists/example_dists_stable_';
  replies.set('expected', '/lists/base');
  replies.set('apt-get', '/lists/base');
  files.set('/lists/base', 10);
  replies.set('optional', `${prefix}main_binary-all_Packages\tmain/binary-all/Packages\tall`);
  const read = async (arch: string, inline: string) => {
    releases.set(
      `${prefix}InRelease`,
      `architectures: arm64 ${arch}\nno-support-for-architecture-all: ${inline}\nsha256:\n ${'a'.repeat(64)} 24 main/binary-all/Packages\n`,
    );
    return (await inventory({})).rows.find((row) => row.key === 'indexes')?.status;
  };
  expect(await read('all', 'packages')).toBe('missing');
  expect(await read('all', 'Packages')).toBe('present');
  expect(await read('ALL', 'packages')).toBe('present');
});

const keys = '-----BEGIN PGP PUBLIC KEY BLOCK-----\n\nYWJj\n-----END PGP PUBLIC KEY BLOCK-----\n';
const sources = [
  ['docker', 'https://docker.example.com/linux/debian', 'trixie', 'stable'],
  ['tailscale', 'https://tailscale.example.com/stable/ubuntu', 'resolute', 'main'],
  ['postgresql', 'https://postgresql.example.com/pub/repos/apt', 'trixie-pgdg', 'main'],
  ['tools', 'https://example.com/apt', 'any-version', 'main'],
].map(([name, uri, distribution, component]) => ({
  architectures: ['amd64'],
  components: [component],
  keys,
  name,
  suite: distribution,
  uri,
}));

test('repository declarations leave package inventory and its native reads unchanged', async () => {
  const plain = fixture();
  const declared = fixture();
  const packages = ['tool'];
  const reading = await declared.inventory({ base: { packages, sources } });
  const baseline = await plain.inventory({ base: { packages } });
  expect(reading.rows.filter((row) => row.key !== 'indexes')).toEqual(
    baseline.rows.filter((row) => row.key !== 'indexes'),
  );
  expect(declared.calls).toEqual(plain.calls);
  expect(JSON.stringify(reading)).not.toContain('example.com');
});

test.each([
  { name: '../other' },
  { name: 'A' },
  { uri: 'https://user@example.com/' },
  { uri: 'http://example.com' },
  { uri: 'https://example.com?x' },
  { uri: 'https://example.com#fragment' },
  { uri: 'https://example.com/\nOther: field' },
  { suite: 'stable main' },
  { components: ['main\nOther: field'] },
  { architectures: ['any'] },
  { architectures: ['amd64', 'amd64'] },
  { keys: 'https://example.com/key.asc' },
  { keys: keys + keys },
  { keys: keys.replace('PUBLIC', 'PRIVATE') },
  { keys: keys.replace('YWJj', 'YWJj\n\nOther: field') },
])('rejects malformed source declarations before reading inventory (%j)', async (fields) => {
  const { calls, inventory } = fixture();
  await expect(
    inventory({ base: { packages: [], sources: [{ ...sources[0], ...fields }] } }),
  ).rejects.toThrow();
  expect(calls).toEqual([]);
});

test('source refresh requires one present trusted index and exact signed evidence for every omitted target', async () => {
  const { reader, files, releases, replies, path, name, calls } = suite('main', 'armhf');
  const actual = `${path}main_binary-arm64_Packages`;
  const requested = { architectures: ['arm64', 'armhf'], components: ['main'] };
  const release = `${path}InRelease`;
  const header = 'Architectures: arm64 armhf\nComponents: main\nSHA256:\n';
  const checksum = 'a'.repeat(64);
  const check = async (text: string) => {
    releases.set(release, text);
    return refreshedIndexes(reader, requested);
  };
  const empty = ` ${checksum} 0 ${name}\n`;
  const present = ` ${checksum} 230 main/binary-arm64/Packages\n`;
  replies.set('apt-get', actual);
  expect(await check(header + present + empty)).toBe(true);
  expect(calls.some((args) => args.includes('Trusted: yes'))).toBe(true);
  expect(await check(header + present)).toBe(false);
  expect(await check(header + present + empty.replace(' 0 ', ' 1 '))).toBe(false);
  expect(await check(header + present + empty.replace('main/', 'other/'))).toBe(false);
  expect(await check(header.replace(' armhf', '') + present + empty)).toBe(false);
  expect(await check(header.replace('main', 'other') + present + empty)).toBe(false);
  expect(await check(header + present + empty.replace('Packages', 'Packages.xz'))).toBe(false);
  replies.set('apt-get', '');
  expect(await check(header + present + empty)).toBe(false);
  files.delete(actual);
  expect(await check(header + present.replace(' 230 ', ' 0 ') + empty)).toBe(false);
});
