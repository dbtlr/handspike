// The task `update` of the apt recipe on real machines, as docs/tasks.md describes it for an operator.
import type { Run } from '@handspike/api/tasks.js';
import { readHistory, runTask } from '@handspike/service/operator.js';
import type { Machine, Rig } from '@handspike/test-rig';
import { expect, test } from 'vite-plus/test';

import { aptNode } from './apt.rig.fixture.js';
import { onGuests } from './rig.fixture.js';

// Starts real virtual machines, so it runs only when asked, on an idle rig: HANDSPIKE_RIG=1.
const enabled = process.env.HANDSPIKE_RIG === '1';

/** What a run or a preview could write: the databases, lists, caches and settings of apt and dpkg. */
const traces = String.raw`find /var/lib/dpkg /var/lib/apt /var/cache/apt /etc/apt /var/log/apt /var/log/dpkg.log -type f -printf '%p %s %T@\n' | sort | sha256sum`;

const outcomes = (run: Run) =>
  Object.fromEntries(
    run.steps.map((step) => [step.key.replace(':arm64', ''), step.held ? 'held' : step.outcome]),
  );

const stepOf = (run: Run, name: string) => run.steps.find((s) => s.key === `${name}:arm64`)!;

async function prove(rig: Rig, machine: Machine, binary: Uint8Array) {
  const node = await aptNode(rig, machine, binary);
  const { apply, bundle, managed, must, native, note, plan, race, select, states, status, w } =
    node;
  const approve = async (...tasks: string[]) =>
    must(
      `/usr/local/bin/handspike-agent approve apt --bundle ${bundle} --action adopt --action install --action release --action uninstall --action upgrade ${tasks.map((name) => `--task ${name}`).join(' ')}`,
    );
  const update = async (input: Run['input'] = {}, preview = false) =>
    (await runTask(w.state, 'apt', { input, preview, task: 'update' })).entries[0]!;
  const last = async () =>
    (await readHistory(w.state, 'apt')).entries.findLast((e): e is Run => e.kind === 'run')!;
  const ended = async () => {
    await expect.poll(async () => (await last()).outcome, { timeout: 60_000 }).not.toBe('owed');
    return last();
  };

  // Managed packages, and libraries that came with them and stay unmanaged. Apt itself upgrades what
  // is installed from one source together, as with `pair`. `share-a` and `share-b` need one library.
  await must(String.raw`deb ord 1.0 arm64; deb pin 1.0 arm64; deb need 1.0 arm64; deb phase 1.0 arm64
deb libsib 1.0 arm64 'Source: sibsrc\n'; deb sib 1.0 arm64 'Source: sibsrc\nDepends: libsib (= 1.0)\n'
deb libother 1.0 arm64; deb oth 1.0 arm64 'Depends: libother\n'
deb libpair 1.0 arm64 'Source: pair\n'; for p in a b; do deb pair-$p 1.0 arm64 'Source: pair\nDepends: libpair\n'; done
deb libshare 1.0 arm64; for p in a b; do deb share-$p 1.0 arm64 'Depends: libshare\n'; done; index`);
  await approve();
  select(
    'libshare',
    'need',
    'ord',
    'oth',
    'pair-a',
    'pair-b',
    'phase',
    'pin',
    'share-a',
    'share-b',
    'sib',
  );
  expect((await apply()).outcome).toBe('verified');
  await must(String.raw`deb ord 2.0 arm64; deb pin 2.0 arm64; apt-mark hold pin >/dev/null
deb need-lib 1.0 arm64; deb need-more 1.0 arm64; deb need 2.0 arm64 'Depends: need-lib, need-more\n'
deb phase 2.0 arm64 'Phased-Update-Percentage: 0\n'
deb libsib 2.0 arm64 'Source: sibsrc\n'; deb sib 2.0 arm64 'Source: sibsrc\nDepends: libsib (= 2.0)\n'
deb libother 2.0 arm64; deb oth 2.0 arm64 'Depends: libother (>= 2.0)\n'
deb libpair 2.0 arm64 'Source: pair\n'; for p in a b; do deb pair-$p 2.0 arm64 'Source: pair\nDepends: libpair (>= 2.0)\n'; done
deb libshare 2.0 arm64; for p in a b; do deb share-$p 2.0 arm64 'Depends: libshare (>= 2.0)\n'; done; index`);
  const automatic = await must('apt-mark showauto | sort');
  await native();

  // The approval of the actions alone does not let the task use them.
  expect(await update()).toMatchObject({
    outcome: 'refused',
    reason: expect.stringContaining('not for the task update'),
    steps: [],
  });
  await approve('update');
  const untouched = await must(traces);
  const preview = await update({}, true);
  expect(preview.outcome).toBe('planned');
  expect(await must(traces)).toBe(untouched);
  const held = {
    need: 'needs new packages: need-lib:arm64 1.0, need-more:arm64 1.0. Review them with "handspike plan"',
    oth: 'upgrade libother:arm64, which is not managed',
    phase: 'Released in phases',
    pin: 'On hold in dpkg. 2.0 waits.',
  };
  for (const [name, reason] of Object.entries(held)) {
    expect(stepOf(preview, name), name).toMatchObject({
      action: null,
      held: true,
      reason: expect.stringContaining(reason),
    });
  }
  expect(stepOf(preview, 'sib')).toMatchObject({
    action: 'upgrade',
    proposed: { also: { 'libsib:arm64': { version: '2.0' } }, version: '2.0' },
    reason: 'Apt offers 2.0. It also upgrades libsib:arm64 (unmanaged).',
  });
  note('a preview lists what would run and why the rest is held, and writes nothing');

  const run = await update();
  expect(run).toMatchObject({ outcome: 'verified' });
  expect(outcomes(run)).toEqual({
    libshare: 'verified',
    need: 'held',
    ord: 'verified',
    oth: 'held',
    'pair-a': 'verified',
    'pair-b': 'verified',
    phase: 'held',
    pin: 'held',
    'share-a': 'verified',
    'share-b': 'verified',
    sib: 'verified',
  });
  expect(stepOf(run, 'ord')).toMatchObject({
    after: { status: 'installed', upgradeCommandRan: true, version: '2.0' },
  });
  expect(stepOf(run, 'sib').also).toMatchObject([
    { after: { version: '2.0' }, before: { version: '1.0' }, key: 'libsib:arm64' },
  ]);
  // The first one of a source takes the other one along, whose own item then claims nothing.
  expect(stepOf(run, 'pair-a').also).toMatchObject([
    { key: 'libpair:arm64' },
    { key: 'pair-b:arm64' },
  ]);
  expect(stepOf(run, 'pair-b')).toMatchObject({ after: { upgradeCommandRan: false } });
  // The library moved with its own item, so the two that need it upgrade alone.
  for (const name of ['libshare', 'share-a', 'share-b']) {
    expect(stepOf(run, name), name).toMatchObject({ after: { upgradeCommandRan: true } });
    expect(stepOf(run, name).also ?? [], name).toEqual([]);
  }
  expect(stepOf(preview, 'share-b')).toMatchObject({
    proposed: { also: { 'libshare:arm64': { version: '2.0' } } },
  });
  expect(await native()).toEqual({
    log: [
      'libpair',
      'libshare',
      'libsib',
      'ord',
      'pair-a',
      'pair-b',
      'share-a',
      'share-b',
      'sib',
    ].map((name) => `upgrade ${name}:arm64 1.0 2.0`),
    unfinished: [],
  });
  expect(await must('apt-mark showauto | sort')).toBe(automatic);
  expect(await last()).toEqual(run);
  const quiet = await update();
  expect(quiet).toMatchObject({ outcome: 'unchanged', quiet: 7 });
  expect(await native()).toEqual({ log: [], unfinished: [] });
  note('each upgrade is a transaction of its own that matches the log of dpkg');

  // The held upgrades go through a review. One of them needs the other library to be selected.
  expect(await plan()).toMatchObject({
    planId: null,
    reason: 'Apt would upgrade libother:arm64, which no group selects.',
  });
  // A plan follows the same rule for a package of the same source.
  await must(
    String.raw`deb libsib 3.0 arm64 'Source: sibsrc\n'; deb sib 3.0 arm64 'Source: sibsrc\nDepends: libsib (= 3.0)\n'; index`,
  );
  select('libother');
  const reviewed = await apply();
  expect(reviewed.outcome).toBe('verified');
  expect(reviewed.steps.map(({ action, key }) => `${action} ${key}`)).toEqual([
    'upgrade libother:arm64',
    'upgrade need:arm64',
    'upgrade oth:arm64',
    'upgrade sib:arm64',
    'upgrade libsib:arm64',
    'install need-lib:arm64',
    'install need-more:arm64',
  ]);
  expect(await states('need-lib', 'need-more')).toEqual([
    'need-lib installed',
    'need-more installed',
  ]);
  expect(await update({ packages: ['need-lib', 'libsib', 'need', 'libother'] })).toMatchObject({
    outcome: 'unchanged',
    quiet: 2,
    steps: ['libsib', 'need-lib'].map((name) => ({
      held: true,
      key: `${name}:arm64`,
      reason: expect.stringContaining('Not managed'),
    })),
  });
  await native();
  note('a held upgrade was completed by a reviewed apply, and its new packages stay unmanaged');

  // A run for an absent Node uses what apt offers when the Node returns.
  await must('deb ord 3.0 arm64; index; systemctl stop handspike-agent');
  await status('disconnected');
  expect((await update({ packages: ['ord'] })).outcome).toBe('owed');
  await must('deb ord 4.0 arm64; index; systemctl start handspike-agent');
  expect(await ended()).toMatchObject({
    outcome: 'verified',
    steps: [{ after: { version: '4.0' }, key: 'ord:arm64' }],
  });
  expect((await native()).log).toEqual(['upgrade ord:arm64 2.0 4.0']);
  note('an owed run upgrades to the version offered when the Node returns');

  // The Agent restarts while a package script runs.
  await must(String.raw`rm -f /srv/out/slow /srv/out/go
printf '#!/bin/sh\n[ "$1" = configure ] || exit 0\ntouch /srv/out/slow\nwhile [ ! -e /srv/out/go ]; do sleep 0.1; done\n' > /srv/post/ord
deb ord 5.0 arm64; rm /srv/post/ord; index`);
  const slow = async () =>
    expect
      .poll(async () => must('ls /srv/out/slow 2>/dev/null || true'), { timeout: 20_000 })
      .toBe('/srv/out/slow');
  const interrupted = update({ packages: ['ord'] });
  await slow();
  await must('systemctl restart handspike-agent');
  expect((await interrupted).outcome).toBe('owed');
  await status('connected');
  await must('touch /srv/out/go');
  const collected = await ended();
  expect(collected).toMatchObject({
    outcome: 'verified',
    steps: [{ after: { upgradeCommandRan: true, version: '5.0' } }],
  });
  expect(collected.steps[0]!.reasonForOutcome).toBeUndefined();
  expect((await native()).log).toEqual(['upgrade ord:arm64 4.0 5.0']);
  note('an upgrade outlives the restarted Agent and runs once');

  // Another tool does the same upgrade, or puts another change in its way, while apt waits.
  await must('deb ord 6.0 arm64; index');
  await race('dpkg -i /srv/repo/pool/ord_6.0_arm64.deb');
  expect(await update({ packages: ['ord'] })).toMatchObject({
    outcome: 'verified',
    steps: [{ after: { upgradeCommandRan: false, version: '6.0' } }],
  });
  await must('deb ord 7.0 arm64; index');
  await race('apt-mark hold ord');
  expect(await update({ packages: ['ord'] })).toMatchObject({
    outcome: 'failed',
    steps: [{ reasonForOutcome: expect.stringMatching(/No package changed\.$/u) }],
  });
  expect((await native()).log).toEqual(['upgrade ord:arm64 5.0 6.0']);
  await must('apt-mark unhold ord >/dev/null');
  // The publisher takes a version back, or stops its release, also while apt waits.
  await race('rm /srv/repo/pool/ord_7.0_arm64.deb; index');
  expect(await update({ packages: ['ord'] })).toMatchObject({
    outcome: 'failed',
    steps: [{ reasonForOutcome: expect.stringContaining('differs from the plan') }],
  });
  await must('deb ord 7.0 arm64; index');
  await race(String.raw`deb ord 7.0 arm64 'Phased-Update-Percentage: 0\n'; index`);
  expect(await update({ packages: ['ord'] })).toMatchObject({
    outcome: 'failed',
    steps: [{ reasonForOutcome: expect.stringContaining('Released in phases') }],
  });
  expect((await native()).log).toEqual([]);
  // Another tool downgrades the package to a version that is then the offered one.
  await must('deb ord 5.0 arm64; deb ord 7.0 arm64; index');
  await race(
    'rm /srv/repo/pool/ord_[67].0_arm64.deb; index; dpkg -i --force-downgrade /srv/repo/pool/ord_5.0_arm64.deb',
  );
  expect(await update({ packages: ['ord'] })).toMatchObject({ outcome: 'failed' });
  expect((await native()).log).toEqual(['upgrade ord:arm64 6.0 5.0']);
  // Without strict pinning apt can take a phased version that is not the offered one.
  await must(String.raw`echo 'APT::Get::Strict-Pinning "false"; APT::Solver::Strict-Pinning "false";' > /etc/apt/apt.conf.d/97pin
deb libsib 4.0 arm64 'Source: sibsrc\nPhased-Update-Percentage: 0\n'; deb libsib 5.0 arm64 'Source: sibsrc\n'
deb sib 4.0 arm64 'Source: sibsrc\nDepends: libsib (= 4.0)\n'; index`);
  expect(stepOf(await update({ packages: ['sib'] }), 'sib')).toMatchObject({
    held: true,
    reason: expect.stringContaining('versions that it does not offer: libsib:arm64'),
  });
  await must('rm /etc/apt/apt.conf.d/97pin /srv/repo/pool/{sib_4,libsib_4,libsib_5}*; index');
  expect((await native()).log).toEqual([]);
  note(
    'an upgrade by another tool is not claimed, and a new hold, a lost offer or a stopped release ends this one',
  );

  // A trigger of another package breaks. The upgrade counts, and the next item changes nothing.
  await must(String.raw`mkdir -p /srv/files/trig-1.0/DEBIAN /srv/files/ord-8.0/usr/share/lab-trig
echo 'interest-noawait /usr/share/lab-trig' > /srv/files/trig-1.0/DEBIAN/triggers; echo x > /srv/files/ord-8.0/usr/share/lab-trig/f
printf '#!/bin/sh\n[ "$1" != triggered ]\n' > /srv/post/trig; deb trig 1.0 arm64; deb ord 8.0 arm64; deb pair-a 3.0 arm64; index
apt-get install -y -q trig >/dev/null`);
  await native();
  const broken = await update({ packages: ['ord', 'pair-a'] });
  expect(broken).toMatchObject({
    outcome: 'partial',
    steps: [
      { after: { unfinished: ['trig:arm64 (half-configured)'], version: '8.0' }, key: 'ord:arm64' },
      {
        key: 'pair-a:arm64',
        outcome: 'failed',
        reasonForOutcome: expect.stringMatching(/trig:arm64.*No package changed\.$/u),
      },
    ],
  });
  expect((await native()).log).toEqual(['upgrade ord:arm64 5.0 8.0']);
  expect(await update()).toMatchObject({
    outcome: 'refused',
    reason: expect.stringContaining('trig:arm64 (half-configured)'),
  });
  await must('dpkg --purge --force-all trig >/dev/null');
  await native();
  note('a broken trigger is named, and nothing else runs until it is repaired');

  // The automatic updates of the system take the same repository.
  await must(String.raw`echo 'Unattended-Upgrade::Origins-Pattern { "origin=Lab"; }; Unattended-Upgrade::Allowed-Origins:: "Lab:lab";' > /etc/apt/apt.conf.d/99auto
rm -f /srv/out/slow /srv/out/go
printf '#!/bin/sh\n[ "$1" = configure ] || exit 0\ntouch /srv/out/slow\nwhile [ ! -e /srv/out/go ]; do sleep 0.1; done\n' > /srv/post/pair-a
deb pair-a 4.0 arm64; rm /srv/post/pair-a; index
systemd-run -q --collect --unit=maintenance unattended-upgrade`);
  await slow();
  const beside = await update({ packages: ['pair-a', 'ord'] });
  expect(beside).toMatchObject({
    outcome: 'refused',
    reason: expect.stringContaining('unfinished'),
  });
  await must(
    'touch /srv/out/go; while systemctl is-active -q maintenance; do sleep 0.2; done; rm /etc/apt/apt.conf.d/99auto',
  );
  // It decides for itself, so it can also upgrade what this task holds.
  expect((await native()).log).toContain('upgrade pair-a:arm64 2.0 4.0');
  expect(await update({ packages: ['pair-a'] })).toMatchObject({ outcome: 'unchanged', quiet: 1 });
  expect((await plan()).steps.find((s) => s.key === 'pair-a:arm64')).toMatchObject({
    action: null,
    reason: expect.stringContaining('Version changed locally from 2.0.'),
  });
  note('an automatic upgrade of the system goes on, and is shown as a local change');

  // Settings of the Node that refresh the lists before an upgrade, or change what apt reports. Only
  // Ubuntu's apt acts on the last one. Each time the repository has a release that apt has not fetched.
  const site = '/etc/apt/apt.conf.d/97site';
  const lists = async () =>
    must(
      String.raw`find /var/lib/apt/lists ! -type d ! -name lock -printf '%p %s %T@\n' | sort | sha256sum`,
    );
  const withSetting = async (setting: string, version: string) => {
    await must(String.raw`for p in a b; do deb share-$p ${version} arm64; done
deb phase ${version} arm64 'Phased-Update-Percentage: 0\n'; index
deb unseen ${version} arm64; sed '/^apt-get update/d' /usr/local/sbin/index | bash; echo '${setting}' > ${site}`);
    const before = await lists();
    const phased = { action: null, held: true, reason: expect.stringContaining(held.phase) };
    const shown = await update({ packages: ['phase', 'share-a'] }, true);
    expect(stepOf(shown, 'share-a'), setting).toMatchObject({ action: 'upgrade' });
    expect(stepOf(shown, 'phase'), setting).toMatchObject(phased);
    // The recipe reads the errors of the real run too. It repairs nothing, and waits for a lock.
    await must('touch /var/lib/dpkg/updates/0001');
    expect(await update({ packages: ['share-a'] }), setting).toMatchObject({
      outcome: 'failed',
      steps: [{ reasonForOutcome: expect.stringContaining('was interrupted') }],
    });
    await must(`rm /var/lib/dpkg/updates/0001; rm -f /run/busy
systemd-run -q --collect python3 -c "import fcntl,time; f=open('/var/cache/apt/archives/lock','w'); fcntl.lockf(f,fcntl.LOCK_EX); open('/run/busy','w'); time.sleep(6)"
while [ ! -e /run/busy ]; do sleep 0.1; done`);
    const ran = await update({ packages: ['phase', 'share-a'] });
    expect(outcomes(ran), setting).toEqual({ phase: 'held', 'share-a': 'verified' });
    expect(
      (await plan()).steps.find((s) => s.key === 'phase:arm64'),
      setting,
    ).toMatchObject({
      action: null,
      reason: expect.stringContaining('phased and not offered'),
    });
    expect(await apply(), setting).toMatchObject({
      outcome: 'verified',
      steps: [{ action: 'upgrade', after: { version }, key: 'share-b:arm64' }],
    });
    expect((await native()).log, setting).toHaveLength(2);
    expect(await lists(), setting).toBe(before);
    await must(`rm ${site}; apt-get update -q`);
    expect(await lists(), 'a refresh would have shown').not.toBe(before);
  };
  await withSetting('APT::Update "true";', '3.0');
  await withSetting('APT::Output-Version "30";', '4.0');
  await withSetting('APT::Version "3.0";', '5.0');
  note('settings of the Node neither stop a plan or an upgrade nor make them refresh the lists');

  // Without the task in its approval the same code upgrades nothing again.
  await must('deb ord 9.0 arm64; index');
  await approve();
  expect((await update({ packages: ['ord'] })).outcome).toBe('refused');
  expect(await native()).toEqual({ log: [], unfinished: [] });
  expect(managed.has('need-lib')).toBe(false);
  note('a new approval without the task ends it');
}

test.runIf(enabled)(
  'a requested upgrade moves what it may and holds the rest, on Debian and Ubuntu',
  async () => onGuests(prove),
  900_000,
);
