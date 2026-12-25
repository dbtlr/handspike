import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { scriptedExecutor } from '../executor/scripted.js';
import { scriptedApt } from './apt-fixture.js';
import {
  aptAdapter,
  aptGetPrefix,
  compareDebianVersions,
  matchesApt,
  parseDpkgList,
  parseMarks,
  parsePolicy,
  parseRemovals,
  readApt,
  describeUnfinished,
} from './apt.js';
import { aptItem } from './schema.js';

// Output the rig's Debian 13 guest (arm64, apt 3.0.4, dpkg 1.22.22) printed, trimmed to a few
// packages: armhf added as a foreign architecture, openssl held, iperf3 removed with its
// configuration files kept, and sl held without ever being installed.
const dpkgList = [
  'adduser\tall\t3.152\tinstall\tok\tinstalled',
  'curl\tarm64\t8.14.1-2+deb13u7\tinstall\tok\tinstalled',
  'dpkg\tarm64\t1.22.22\tinstall\tok\tinstalled',
  'iperf3\tarm64\t3.18-2+deb13u2\tdeinstall\tok\tconfig-files',
  'libc6\tarm64\t2.41-12+deb13u6\tinstall\tok\tinstalled',
  'libc6\tarmhf\t2.41-12+deb13u6\tinstall\tok\tinstalled',
  'libzstd1\tarm64\t1.5.7+dfsg-1+deb13u1\tinstall\tok\tinstalled',
  'libzstd1\tarmhf\t1.5.7+dfsg-1+deb13u1\tinstall\tok\tinstalled',
  'openssl\tarm64\t3.5.7-1~deb13u3\thold\tok\tinstalled',
  'sl\tarm64\t\thold\tok\tnot-installed',
  '',
].join('\n');

const policy = `openssl:
  Installed: 3.5.7-1~deb13u3
  Candidate: 3.5.10-1~deb13u1
  Version table:
     3.5.10-1~deb13u1 500
        500 mirror+file:/etc/apt/mirrors/debian-security.list trixie-security/main arm64 Packages
     3.5.9-1~deb13u1 500
        500 mirror+file:/etc/apt/mirrors/debian.list trixie/main arm64 Packages
 *** 3.5.7-1~deb13u3 100
        100 /var/lib/dpkg/status
curl:
  Installed: 8.14.1-2+deb13u7
  Candidate: 8.14.1-2+deb13u7
  Version table:
     8.23.0-2~bpo13+1 100
        100 mirror+file:/etc/apt/mirrors/debian.list trixie-backports/main arm64 Packages
 *** 8.14.1-2+deb13u7 500
        500 mirror+file:/etc/apt/mirrors/debian.list trixie/main arm64 Packages
        100 /var/lib/dpkg/status
libzstd1:armhf:
  Installed: 1.5.7+dfsg-1+deb13u1
  Candidate: 1.5.7+dfsg-1+deb13u1
  Version table:
 *** 1.5.7+dfsg-1+deb13u1 500
        500 mirror+file:/etc/apt/mirrors/debian-security.list trixie-security/main armhf Packages
        100 /var/lib/dpkg/status
iperf3:
  Installed: (none)
  Candidate: 3.18-2+deb13u2
  Version table:
     3.18-2+deb13u2 500
        500 mirror+file:/etc/apt/mirrors/debian.list trixie/main arm64 Packages
        100 /var/lib/dpkg/status
`;

const removal = `NOTE: This is only a simulation!
      apt-get needs root privileges for real execution.
      Keep also in mind that locking is deactivated,
      so don't depend on the relevance to the real current situation!
Reading package lists...
Building dependency tree...
Reading state information...
The following packages were automatically installed and are no longer required:
  libiperf0 libldap2 libnghttp3-9 librtmp1 libsasl2-2 libsasl2-modules-db
  libsctp1 libssh2-1t64
Use 'apt autoremove' to remove them.
The following packages will be REMOVED:
  curl libcurl4t64
0 upgraded, 0 newly installed, 2 to remove and 34 not upgraded.
Remv curl [8.14.1-2+deb13u7]
Remv libcurl4t64 [8.14.1-2+deb13u7]
`;

test('dpkg-query lists present packages by the names apt prints, with the native architecture and every hold', () => {
  const { native, packages, held } = parseDpkgList(dpkgList);
  expect(native).toBe('arm64');
  expect(packages.map((row) => [row.name, row.architecture, row.version, row.held])).toEqual([
    ['adduser', 'all', '3.152', false],
    ['curl', 'arm64', '8.14.1-2+deb13u7', false],
    ['dpkg', 'arm64', '1.22.22', false],
    ['libc6', 'arm64', '2.41-12+deb13u6', false],
    ['libc6:armhf', 'armhf', '2.41-12+deb13u6', false],
    ['libzstd1', 'arm64', '1.5.7+dfsg-1+deb13u1', false],
    ['libzstd1:armhf', 'armhf', '1.5.7+dfsg-1+deb13u1', false],
    ['openssl', 'arm64', '3.5.7-1~deb13u3', true],
  ]);
  expect(held).toEqual([
    { name: 'openssl', architecture: 'arm64' },
    { name: 'sl', architecture: 'arm64' },
  ]);
  expect(() => parseDpkgList('curl arm64 8.14.1\n')).toThrow('shape');
  expect(() => parseDpkgList('curl\tarm64\t1\tinstall\tok\tinstalled\n')).toThrow('architecture');
});

test('apt-mark names a foreign package with its architecture and a native one without', () => {
  expect([...parseMarks('libc6\nlibzstd1\nlibzstd1:armhf\nzstd\n')]).toEqual([
    'libc6',
    'libzstd1',
    'libzstd1:armhf',
    'zstd',
  ]);
});

test('apt-cache policy gives each package’s installed and candidate versions', () => {
  expect(Object.fromEntries(parsePolicy(policy))).toEqual({
    openssl: { installed: '3.5.7-1~deb13u3', candidate: '3.5.10-1~deb13u1' },
    curl: { installed: '8.14.1-2+deb13u7', candidate: '8.14.1-2+deb13u7' },
    'libzstd1:armhf': { installed: '1.5.7+dfsg-1+deb13u1', candidate: '1.5.7+dfsg-1+deb13u1' },
    iperf3: { installed: null, candidate: '3.18-2+deb13u2' },
  });
});

test('a simulated removal names every package apt would remove', () => {
  expect(parseRemovals(removal)).toEqual(['curl', 'libcurl4t64']);
  expect(parseRemovals('Remv libzstd1:armhf [1.5.7+dfsg-1+deb13u1]\n')).toEqual(['libzstd1:armhf']);
  // A removal apt purges, as when its configuration sets APT::Get::Purge, is a removal too.
  expect(parseRemovals('Purg toilet [0.3-3]\nPurg toilet-fonts [0.3-3]\n')).toEqual([
    'toilet',
    'toilet-fonts',
  ]);
});

test.each([
  ['3.5.10-1~deb13u1', '3.5.7-1~deb13u3', 1],
  ['1.0~rc1', '1.0', -1],
  ['1:0.9', '2.0', 1],
  ['2.41-12+deb13u6', '2.41-12+deb13u4', 1],
  ['8.23.0-2~bpo13+1', '8.14.1-2+deb13u7', 1],
  ['1.5.7+dfsg-1', '1.5.7+dfsg-1+deb13u1', -1],
  ['1.0', '1.0-0', 0],
  ['1.0a', '1.0+', -1],
  ['5.2.37-2+b10', '5.2.37-2', 1],
  ['0010', '10', 0],
  ['1.0-1', '1.0-1', 0],
])('%s compared with %s is %i, as dpkg --compare-versions answers', (a, b, expected) => {
  expect(compareDebianVersions(a, b)).toBe(expected);
});

test('a bare item matches the native or architecture-independent package; a qualified one its architecture', () => {
  const item = (name: string) => aptItem.parse({ manager: 'apt', name, state: 'present' });
  const libc6 = { name: 'libc6', architecture: 'arm64' };
  const foreign = { name: 'libc6:armhf', architecture: 'armhf' };
  const adduser = { name: 'adduser', architecture: 'all' };
  expect(matchesApt(libc6, item('libc6'))).toBe(true);
  expect(matchesApt(foreign, item('libc6'))).toBe(false);
  expect(matchesApt(foreign, item('libc6:armhf'))).toBe(true);
  expect(matchesApt(libc6, item('libc6:arm64'))).toBe(true);
  expect(matchesApt(libc6, item('libc6:armhf'))).toBe(false);
  expect(matchesApt(adduser, item('adduser'))).toBe(true);
  expect(matchesApt(libc6, item('libc6-dev'))).toBe(false);
});

function machine() {
  const apt = scriptedApt();
  const executor = scriptedExecutor(makeScratchDirectory('apt'), apt.programs);
  return { ...apt, executor };
}

test('apt reads as the managed account: rows, reasons, holds and updates from the index on the Node', async () => {
  const m = machine();
  m.install('curl', '8.14.1-2+deb13u7');
  m.install('adduser', '3.152', { architecture: 'all', mark: 'auto' });
  m.install('openssl', '3.5.7-1~deb13u3', { want: 'hold' });
  m.install('libzstd1:armhf', '1.5.7+dfsg-1');
  m.install('iperf3', '3.18-2+deb13u2', { status: 'config-files', want: 'deinstall' });
  m.state.index.set('openssl', '3.5.10-1~deb13u1').set('libzstd1:armhf', '1.5.7+dfsg-1+deb13u1');
  const reading = await readApt(m.executor);
  expect(reading).toMatchObject({
    installed: true,
    native: 'arm64',
    refreshedAt: '2026-12-15T23:48:40.000Z',
    interrupted: false,
  });
  expect(reading.rows).toEqual([
    {
      manager: 'apt',
      name: 'dpkg',
      architecture: 'arm64',
      versions: ['1.22.22'],
      candidate: '1.22.22',
      reason: 'direct',
      outdated: false,
      held: false,
    },
    expect.objectContaining({ name: 'curl', reason: 'direct', outdated: false }),
    expect.objectContaining({ name: 'adduser', architecture: 'all', reason: 'dependency' }),
    expect.objectContaining({ name: 'openssl', outdated: true, held: true }),
    expect.objectContaining({ name: 'libzstd1:armhf', architecture: 'armhf', outdated: true }),
  ]);
  // No read asks for sudo.
  expect(m.state.runs.some((run) => run.startsWith('sudo'))).toBe(false);
});

test('without a package index every update status is unknown, never current', async () => {
  const m = machine();
  m.install('openssl', '3.5.7-1~deb13u3');
  m.state.index.set('openssl', '3.5.10-1~deb13u1');
  m.state.refreshed = null;
  const reading = await readApt(m.executor);
  expect(reading.refreshedAt).toBeNull();
  expect(reading.rows.every((row) => row.outdated === undefined)).toBe(true);
  expect(m.state.runs.some((run) => run.startsWith('apt-cache'))).toBe(false);
});

test('a Node without apt in /usr/bin reads as apt not installed, running nothing else', async () => {
  const m = machine();
  m.state.present = false;
  expect(await readApt(m.executor)).toEqual({
    installed: false,
    native: null,
    refreshedAt: null,
    interrupted: false,
    rows: [],
    held: [],
    unfinished: [],
  });
  expect(m.state.runs).toEqual(['inspect']);
});

test('an interrupted dpkg is reported from its journal', async () => {
  const m = machine();
  m.state.interrupted = true;
  expect((await readApt(m.executor)).interrupted).toBe(true);
});

test.each([
  'unpacked',
  'half-configured',
  'half-installed',
  'triggers-awaited',
  'triggers-pending',
])(
  'a package dpkg lists as %s is reported as unfinished, though the capture asks only for others',
  async (status) => {
    const m = machine();
    m.install('curl', '8.14.1-2');
    m.install('jq', '1.7.1-6', { status: status as 'unpacked' });
    const reading = await readApt(m.executor, (row) => row.name === 'curl');
    expect(reading.rows.map((row) => row.name)).toEqual(['curl']);
    expect(reading).toMatchObject({
      interrupted: false,
      unfinished: [{ name: 'jq', architecture: 'arm64', version: '1.7.1-6', state: status }],
    });
  },
);

test('dpkg’s error flag, not the state, says that a package must be unpacked again', async () => {
  const m = machine();
  m.install('failed-unpack', '1', { reinstall: true, status: 'half-installed' });
  m.install('failed-removal', '1', { status: 'half-installed', want: 'deinstall' });
  expect((await readApt(m.executor)).unfinished).toEqual([
    {
      name: 'failed-unpack',
      architecture: 'arm64',
      version: '1',
      state: 'half-installed',
      reinstall: true,
    },
    { name: 'failed-removal', architecture: 'arm64', version: '1', state: 'half-installed' },
  ]);
});

test('an unfinished package is named with the repair that works for it', () => {
  const of = (name: string, state: string, reinstall?: true) => ({
    name,
    architecture: 'arm64',
    state,
    version: '1:2.0-1',
    ...(reinstall && { reinstall }),
  });
  const held = 'so Handspike holds every apt change;';
  expect(describeUnfinished([of('jq', 'half-configured')])).toBe(
    `dpkg has not finished installing jq 1:2.0-1 (half-configured), ${held} run sudo dpkg --configure -a on the Node, then plan again`,
  );
  expect(describeUnfinished([of('jq', 'half-installed', true)])).toBe(
    `dpkg has not finished installing jq 1:2.0-1 (half-installed), ${held} run sudo apt-get install --reinstall jq=1:2.0-1 on the Node, then plan again`,
  );
  expect(describeUnfinished([of('jq', 'half-installed')])).toBe(
    `dpkg has not finished removing jq 1:2.0-1 (half-installed), ${held} fix what made its removal fail, run sudo apt-get remove jq on the Node, then plan again`,
  );
  expect(
    describeUnfinished([
      of('jq', 'unpacked'),
      of('libc6:armhf', 'half-installed', true),
      of('tree', 'half-installed'),
      ...['a1', 'a2', 'a3', 'a4'].map((name) => of(name, 'unpacked')),
    ]),
  ).toBe(
    `dpkg has not finished installing jq 1:2.0-1 (unpacked), libc6:armhf 1:2.0-1 (half-installed), a1 1:2.0-1 (unpacked), a2 1:2.0-1 (unpacked), a3 1:2.0-1 (unpacked) and 1 more, or removing tree 1:2.0-1 (half-installed), ${held} fix what made the removal of tree fail, run sudo apt-get install --reinstall libc6:armhf=1:2.0-1, run sudo apt-get remove tree, run sudo dpkg --configure -a on the Node, then plan again`,
  );
});

test('a failed read rejects, naming the command and nothing apt printed', async () => {
  const m = machine();
  m.state.fail.set('apt-mark showauto', { code: 100, stdout: '', stderr: 'E: secret' });
  await expect(readApt(m.executor)).rejects.toThrow('apt-mark showauto failed with code 100');
  await expect(readApt(m.executor)).rejects.not.toThrow('secret');
});

test('a simulated removal names the other packages apt would remove, or null when apt refuses', async () => {
  const m = machine();
  m.install('curl', '8.14.1-2+deb13u7');
  m.install('libcurl4t64', '8.14.1-2+deb13u7', { mark: 'auto' });
  m.state.dependents.set('libcurl4t64', ['curl']);
  expect(await aptAdapter.removes(m.executor, 'libcurl4t64', 'arm64')).toMatchObject({
    others: ['curl'],
  });
  expect(await aptAdapter.removes(m.executor, 'curl', 'arm64')).toEqual({ others: [], moves: [] });
  m.state.protectedPackages.add('curl');
  expect(await aptAdapter.removes(m.executor, 'curl', 'arm64')).toBeNull();
  expect(m.state.runs.filter((run) => run.startsWith('apt-get'))).toEqual([
    'apt-get -s remove libcurl4t64',
    'apt-get -s remove curl',
    'apt-get -s remove curl',
  ]);
});

test('a name no package has never stands for the packages it matches as a pattern', async () => {
  const m = machine();
  m.install('figlet', '2.2.5-3+b2');
  m.state.index.set('figlet', '2.2.5-3+b2').set('libfiglet0', '2.2.5-3+b2');
  expect(await aptAdapter.removes(m.executor, 'fig.et', 'arm64')).toBeNull();
  expect(await aptAdapter.remove(m.executor, 'fig.et')).toMatchObject({ ok: false });
  expect(await aptAdapter.install(m.executor, 'fig.et')).toMatchObject({ ok: false });
  expect(await aptAdapter.upgrade(m.executor, 'fig.et')).toMatchObject({ ok: false });
  expect(m.state.packages.get('figlet')?.status).toBe('installed');
  expect(m.state.packages.has('libfiglet0')).toBe(false);
});

test('each change runs apt-get through sudo noninteractively, never letting apt remove or change a hold', async () => {
  const m = machine();
  m.state.index.set('curl', '8.14.1-2+deb13u7');
  await aptAdapter.refresh(m.executor);
  await aptAdapter.install(m.executor, 'curl');
  await aptAdapter.upgrade(m.executor, 'curl');
  await aptAdapter.remove(m.executor, 'curl');
  expect(m.changesSince()).toEqual([
    'apt-get update --error-on=any',
    'apt-get install --no-remove curl',
    'apt-get install --only-upgrade --no-remove curl',
    'apt-get remove curl',
  ]);
  expect(aptGetPrefix).toEqual([
    '-k',
    '-A',
    '-u',
    'root',
    'DEBIAN_FRONTEND=noninteractive',
    '/usr/bin/apt-get',
    '-y',
    '-q',
    '-o',
    'APT::Cmd::Pattern-Only=true',
    '-o',
    'APT::Get::Purge=false',
    '-o',
    'Dpkg::Options::=--force-confdef',
    '-o',
    'Dpkg::Options::=--force-confold',
    '-o',
    'DPkg::Lock::Timeout=120',
  ]);
  expect(aptGetPrefix).not.toContain('--allow-change-held-packages');
  // Each runs from the root folder, without the account's environment, with nothing on stdin.
  expect(m.state.sudoOptions).toEqual(
    Array.from({ length: 4 }, () =>
      expect.objectContaining({ cwd: '/', input: '', isolated: true }),
    ),
  );
});

test('a refused change fails naming the command, never what apt printed', async () => {
  const m = machine();
  m.install('curl', '8.14.1-2+deb13u7', { want: 'hold' });
  expect(await aptAdapter.upgrade(m.executor, 'curl')).toEqual({
    ok: false,
    detail: 'apt-get install --only-upgrade --no-remove curl exited with code 100',
  });
});

test('apt reports its preferred candidate, leaves failed and inconclusive lookups unknown', async () => {
  const m = machine();
  m.install('example-tool', '18.1');
  const key = 'apt-cache policy example-tool';
  m.state.fail.set(
    key,
    okPolicy(
      'example-tool:\n  Installed: 18.1\n  Candidate: 19\n  Version table:\n     19 500\n     18.2 100\n',
    ),
  );
  expect((await readApt(m.executor, (row) => row.name === 'example-tool')).rows[0]).toMatchObject({
    candidate: '19',
    outdated: true,
  });
  for (const result of [
    okPolicy(''),
    okPolicy('example-tool:\n  Candidate: (none)\n'),
    { code: 100, stdout: '', stderr: 'secret' },
  ]) {
    m.state.fail.set(key, result);
    const row = (await readApt(m.executor, (r) => r.name === 'example-tool')).rows[0];
    expect(row?.versions).toEqual(['18.1']);
    expect(row?.outdated).toBeUndefined();
    expect(row?.candidate).toBeUndefined();
  }
});
function okPolicy(stdout: string) {
  return { code: 0, stdout, stderr: '' };
}

test('an install alongside a pin requires a verified single-package plan and preserves the automatic mark', async () => {
  const m = machine();
  m.install('libexample', '18.1', { mark: 'auto' });
  m.state.index.set('example-cli', '18.2');
  const args = 'install --no-remove --trivial-only example-cli=18.2';
  const key = `apt-get -s ${args}`;
  const run = () => aptAdapter.install(m.executor, 'example-cli=18.2', { aptPins: ['libexample'] });
  m.state.fail.set(
    key,
    okPolicy(
      'Inst example-cli (18.2 localhost [arm64])\nInst libexample [18.1] (19 localhost [arm64])\n',
    ),
  );
  expect(await run()).toMatchObject({ ok: false });
  m.state.fail.set(key, okPolicy(''));
  expect(await run()).toMatchObject({ ok: false });
  expect(m.changesSince()).toEqual([]);
  m.state.fail.clear();
  expect(await run()).toMatchObject({ ok: true });
  expect(m.changesSince()).toEqual([`apt-get ${args}`]);
  expect(m.state.packages.get('libexample')).toMatchObject({ version: '18.1', mark: 'auto' });
});

test('an apt pin absent from the Node cannot be installed by a different upgrade', async () => {
  const m = machine();
  m.install('client', '18.1');
  m.state.index.set('client', '18.2');
  m.state.fail.set(
    'apt-get -s install --only-upgrade --no-remove --trivial-only client=18.2',
    okPolicy('Inst client [18.1] (18.2 localhost [arm64])\nInst library (19 localhost [arm64])\n'),
  );
  expect(
    await aptAdapter.upgrade(m.executor, 'client=18.2', { aptPins: ['library'] }),
  ).toMatchObject({ ok: false });
  expect(m.changesSince()).toEqual([]);
  expect(m.state.packages.has('library')).toBe(false);
});

/** A client whose next version makes apt move its library to `to`, beside an unrelated package. */
function clientMachine(to: string) {
  const m = machine();
  m.install('client', '18.1');
  m.install('library', '18.1', { mark: 'auto' });
  m.install('other', '1');
  m.state.index.set('client', '18.2').set('library', to);
  m.state.moves.set('client=18.2', new Map([['library', to]]));
  return m;
}

test.each([
  ['19', { within: '>=18 <19' }, 'move library from 18.1 to 19, outside >=18 <19'],
  ['18.2', {}, 'move library from 18.1 to 18.2, which has no permission to change automatically'],
] as const)(
  'an upgrade that moves a declared library to %s against %o is held before a write',
  async (to, permission, reason) => {
    const m = clientMachine(to);
    expect(
      await aptAdapter.upgrade(m.executor, 'client=18.2', {
        aptPeers: [{ name: 'library', ...permission }],
      }),
    ).toEqual({ ok: false, detail: expect.stringContaining(reason) });
    expect(m.changesSince()).toEqual([]);
  },
);

test('a permitted move goes ahead at the version apt simulated, and peers that stay are named at theirs', async () => {
  const m = clientMachine('18.2');
  expect(
    await aptAdapter.upgrade(m.executor, 'client=18.2', {
      aptPeers: [
        { name: 'library:arm64', within: '>=18 <19' },
        { name: 'other' },
        { name: 'missing', within: 'latest' },
      ],
    }),
  ).toMatchObject({ ok: true });
  expect(m.changesSince()).toEqual([
    'apt-get install --only-upgrade --no-remove client=18.2 library=18.2 other=1',
  ]);
  expect(m.state.packages.get('library')).toMatchObject({ version: '18.2', mark: 'auto' });
});

test('an upgrade is held when naming a declared package would replace it with another build of its version', async () => {
  const m = clientMachine('18.2');
  m.state.rebuilt.add('other');
  expect(
    await aptAdapter.upgrade(m.executor, 'client=18.2', {
      aptPeers: [{ name: 'library', within: 'latest' }, { name: 'other' }],
    }),
  ).toEqual({
    ok: false,
    detail:
      'apt cannot change client: it would also replace other 1 with another build of that version',
  });
  expect(m.changesSince()).toEqual([]);
});

test('an upgrade is held, naming the packages, when apt refuses them at their simulated versions', async () => {
  const m = clientMachine('18.2');
  m.state.fail.set('apt-get -s install --only-upgrade --no-remove client=18.2 other=1', {
    code: 100,
    stdout: '',
    stderr: '',
  });
  expect(
    await aptAdapter.upgrade(m.executor, 'client=18.2', { aptPeers: [{ name: 'other' }] }),
  ).toEqual({ ok: false, detail: 'apt cannot change client together with other=1' });
  expect(m.changesSince()).toEqual([]);
});

test('an upgrade is held when naming the declared packages drops a change apt planned', async () => {
  const m = clientMachine('18.2');
  m.state.fail.set(
    'apt-get -s install --only-upgrade --no-remove client=18.2 other=1',
    okPolicy('Inst client [18.1] (18.2 localhost [arm64])\n'),
  );
  expect(
    await aptAdapter.upgrade(m.executor, 'client=18.2', { aptPeers: [{ name: 'other' }] }),
  ).toEqual({
    ok: false,
    detail: 'apt cannot change client: its plan no longer changes library',
  });
  expect(m.changesSince()).toEqual([]);
});

test('an upgrade names a missing declared package at the version it installs, or excludes it when the index offers it', async () => {
  const m = clientMachine('18.2');
  m.state.packages.delete('library');
  m.state.index.set('extra', '5').set('leftover', '1');
  m.install('leftover', '1', { status: 'config-files', want: 'deinstall' });
  const run = () =>
    aptAdapter.upgrade(m.executor, 'client=18.2', {
      aptPeers: [
        { name: 'library', within: '>=18 <19' },
        { name: 'extra' },
        { name: 'leftover' },
        { name: 'unknown' },
      ],
    });
  expect(await run()).toMatchObject({ ok: true });
  expect(m.changesSince()).toEqual([
    'apt-get install --only-upgrade --no-remove client=18.2 library=18.2 extra- leftover-',
  ]);
  expect(m.state.packages.get('library')).toMatchObject({ version: '18.2', mark: 'auto' });
  expect(m.state.packages.has('extra')).toBe(false);
});

test('an undeclared dependency may move with an upgrade', async () => {
  const m = clientMachine('19');
  expect(
    await aptAdapter.upgrade(m.executor, 'client=18.2', {
      aptPeers: [{ name: 'other' }],
    }),
  ).toMatchObject({ ok: true });
  expect(m.state.packages.get('library')?.version).toBe('19');
});

test('a fresh install checks what it moves without naming other packages, which would mark them manual', async () => {
  const m = clientMachine('18.2');
  m.state.packages.delete('client');
  const install = (within: string) =>
    aptAdapter.install(m.executor, 'client=18.2', { aptPeers: [{ name: 'library', within }] });
  expect(await install('<18.2')).toMatchObject({ ok: false });
  expect(m.changesSince()).toEqual([]);
  expect(await install('<19')).toMatchObject({ ok: true });
  expect(m.changesSince()).toEqual(['apt-get install --no-remove client=18.2']);
  expect(m.state.packages.get('library')).toMatchObject({ version: '18.2', mark: 'auto' });
});

test('a simulation that fails, or names a declared package without a version, permits no write', async () => {
  const m = clientMachine('18.2');
  const run = () =>
    aptAdapter.upgrade(m.executor, 'client=18.2', {
      aptPeers: [{ name: 'library', within: 'latest' }],
    });
  const key = 'apt-get -s install --only-upgrade --no-remove client=18.2';
  m.state.fail.set(key, { code: 100, stdout: '', stderr: '' });
  expect(await run()).toMatchObject({ ok: false });
  m.state.fail.set(key, okPolicy('Inst client [18.1] (18.2 localhost [arm64])\nInst library\n'));
  expect(await run()).toMatchObject({ ok: false });
  expect(m.changesSince()).toEqual([]);
});
