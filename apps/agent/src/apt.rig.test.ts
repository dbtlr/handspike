// The apt recipe on real machines: real apt, dpkg, systemd and root, with packages made for the test.
import { cpSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import type { Attempt } from '@handspike/api/changes.js';
import { startHub } from '@handspike/hub/src/hub.js';
import {
  applyPlan,
  planChanges,
  readHistory,
  readStatus,
  request,
} from '@handspike/service/operator.js';
import type { Machine, Rig } from '@handspike/test-rig';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { expect, onTestFinished, test } from 'vite-plus/test';
import { z } from 'zod';

import { workspace } from './loopback.fixture.js';
import { guest, onGuests, run } from './rig.fixture.js';

// Starts real virtual machines, so it runs only when asked, on an idle rig: HANDSPIKE_RIG=1.
const enabled = process.env.HANDSPIKE_RIG === '1';
const root = resolve(import.meta.dirname, '../../..');

// `deb name version architecture [control lines]` makes a package, with a debconf script that leaves
// a trace and the postinst in /srv/post/<name>, if any. `index` publishes all of them. `race` holds
// the lock of dpkg until the recipe has planned and its apt waits, and then runs a command.
const tools = String.raw`
mkdir -p /srv/off /srv/repo/pool /srv/post /srv/out
systemctl disable --now apt-daily.timer apt-daily-upgrade.timer unattended-upgrades 2>/dev/null || true
for f in /etc/apt/sources.list /etc/apt/sources.list.d/*; do if [ -f "$f" ]; then mv "$f" /srv/off/; fi; done
echo 'deb [trusted=yes] file:/srv/repo lab main' > /etc/apt/sources.list.d/lab.list
cat > /usr/local/sbin/deb <<'X'
#!/bin/bash
set -e; t=$(mktemp -d /srv/deb-XXXX); mkdir -p $t/DEBIAN $t/usr/share/$1-$3; echo $2 > $t/usr/share/$1-$3/version
printf 'Package: %s\nVersion: %s\nArchitecture: %s\nMaintainer: Lab <lab@example.com>\nDescription: lab\n%b' "$1" "$2" "$3" "$4" > $t/DEBIAN/control
printf '#!/bin/sh\necho "%s %s" >> /srv/out/config\n' $1 $2 > $t/DEBIAN/config
printf 'Template: %s/q\nType: string\nDescription: q\n' $1 > $t/DEBIAN/templates; chmod 755 $t/DEBIAN/config
if [ -f /srv/post/$1 ]; then install -m 755 /srv/post/$1 $t/DEBIAN/postinst; fi
if [ -d /srv/files/$1-$2 ]; then cp -r /srv/files/$1-$2/. $t/; fi
dpkg-deb -b $t /srv/repo/pool/$1_$2_$3.deb >/dev/null; rm -r $t
X
cat > /usr/local/sbin/index <<'X'
#!/bin/bash
set -e; cd /srv/repo
for A in arm64 armhf; do D=dists/lab/main/binary-$A; mkdir -p $D; : > $D/Packages
  for f in pool/*.deb; do a=$(dpkg-deb -f $f Architecture); if [ $a = $A ] || [ $a = all ]; then
    { dpkg-deb -f $f; echo "Filename: $f"; echo "Size: $(stat -c %s $f)"; echo "SHA256: $(sha256sum $f | cut -d' ' -f1)"; echo; } >> $D/Packages; fi; done; done
cd dists/lab; { printf 'Origin: Lab\nLabel: Lab\nSuite: lab\nCodename: lab\nArchitectures: arm64 armhf\nComponents: main\nDate: %s\nSHA256:\n' "$(LC_ALL=C date -Ru | sed 's/+0000/UTC/')"
  for A in arm64 armhf; do p=main/binary-$A/Packages; echo " $(sha256sum $p | cut -d' ' -f1) $(stat -c %s $p) $p"; done; } > Release
apt-get update -q 2>&1 | grep -E '^(E|W)' && exit 1; exit 0
X
cat > /usr/local/sbin/race <<'X'
#!/usr/bin/python3
import fcntl, os, subprocess, sys, time
lock = open('/var/lib/dpkg/lock-frontend', 'w'); fcntl.lockf(lock, fcntl.LOCK_EX); open('/run/race', 'w').close()
while subprocess.run(['pgrep', '-f', '^apt-get.*handspike-apt'], stdout=subprocess.DEVNULL).returncode: time.sleep(0.05)
time.sleep(0.3)
done = subprocess.run(sys.argv[1], shell=True, env={**os.environ, 'DPKG_FRONTEND_LOCKED': '1'}, capture_output=True, text=True)
open('/srv/out/race', 'w').write(f'{done.returncode} {done.stdout} {done.stderr}')
X
chmod 755 /usr/local/sbin/*; dpkg --add-architecture armhf
deb bystander 1.0 arm64; index; apt-get install -y -q bystander >/dev/null`;

/** A format of dpkg-query, whose fields look like those of a template. */
const fields = (text: string) => `-f='${text.replaceAll('<', '${').replaceAll('>', '}')}\\n'`;

async function prove(rig: Rig, machine: Machine, binary: Uint8Array) {
  const { install, must } = guest(rig, machine);
  const note = (text: string) => process.stderr.write(`${machine.kind}: ${text}\n`);
  const w = workspace();
  cpSync(join(root, 'examples/inventory/recipes'), join(w.fleet, 'recipes'), { recursive: true });
  // What the recipe manages stays selected, so that a case proposes only its own changes.
  const managed = new Set<string>();
  const declare = (declared: Record<string, string[]>, on?: { tagsAny: string[] }) => {
    const groups = Object.fromEntries(
      Object.entries(declared).map(([name, packages]) => [name, { input: { packages } }]),
    );
    const nodes = { 'node-a': { account: 'builder', os: 'linux', tags: [] } };
    writeFileSync(
      join(w.fleet, 'fleet.json'),
      JSON.stringify({ nodes, recipes: { apt: { groups, ...(on ? { on } : {}) } } }),
    );
  };
  const select = (...packages: string[]) =>
    declare({ base: [...new Set([...managed, ...packages])] });
  select('bystander');
  const hub = await startHub(w.state, '127.0.0.1:0', runOpenssl, () => {}, w);
  onTestFinished(async () => hub.stop());
  await request(w.state, 'node-a');
  await Promise.all([
    install({ hub: hub.origin, pair: join(w.state, 'pairings/node-a.json') }, binary),
    must(tools),
  ]);
  const status = async (wanted: string) =>
    expect
      .poll(async () => (await readStatus(w.state))[0]?.status, { timeout: 40_000 })
      .toBe(wanted);
  await status('connected');
  const main = resolve(import.meta.dirname, '../../hub/src/main.ts');
  const { text } = await run([process.execPath, main, 'bundle', 'apt', '--fleet', w.fleet]);
  const { bundle } = z.object({ bundle: z.string() }).parse(JSON.parse(text));

  const plan = async (handBack = false) =>
    (await planChanges(w.state, 'apt', 'node-a', handBack)).entries[0]!;
  /** The steps with an action, and the packages that are managed from now on. */
  const acted = (attempt: Attempt) => {
    const steps = attempt.steps.filter((step) => step.action !== null);
    for (const { key, outcome, reason } of steps) {
      if (outcome === 'verified' && reason.startsWith('Selected')) {
        managed.add(key.split(':')[0]!);
      }
    }
    return { ...attempt, steps };
  };
  const last = async () =>
    acted(
      (await readHistory(w.state, 'apt')).entries.findLast(
        (e): e is Attempt => e.kind === 'apply',
      )!,
    );
  const ended = async () => {
    await expect.poll(async () => (await last()).outcome, { timeout: 60_000 }).not.toBe('owed');
    return last();
  };
  /** Review what is selected, and apply it. */
  const apply = async (handBack = false) => {
    const { planId, reason } = await plan(handBack);
    expect(planId, reason).not.toBeNull();
    return acted(await applyPlan(w.state, 'apt', planId!));
  };
  /** What dpkg itself recorded since the last call, and every package that is not plainly installed. */
  const native = async () => {
    const [log, state] = (
      await must(
        `grep -hE ' (install|upgrade|remove) ' /var/log/dpkg.log | cut -d' ' -f3- | sort; echo ==; dpkg-query -W ${fields('<Package>:<Architecture> <db:Status-Abbrev>')} | grep -vE ' ([hi]i|rc) *$' || true; : > /var/log/dpkg.log`,
      )
    ).split('==');
    return {
      log: log!.trim().split('\n').filter(Boolean),
      unfinished: state!.trim().split('\n').filter(Boolean),
    };
  };
  await native();
  /** Everything that dpkg knows, to show that a refusal changed nothing. */
  const database = async () =>
    must(`dpkg-query -W ${fields('<Package>:<Architecture> <Status> <Version>')} | sha256sum`);

  // Adopting and handing back change only records, so they work before root approves anything.
  await must(
    'deb own-a 1.0 arm64; deb own-b 1.0 all; index; apt-get install -y -q own-a own-b >/dev/null; apt-mark auto own-b >/dev/null',
  );
  await native();
  const untouched = await database();
  const marks = await must('apt-mark showauto | sort');
  declare({ base: ['own-a', 'own-b'], more: ['own-b'] });
  expect(await apply()).toMatchObject({
    outcome: 'verified',
    steps: [
      { action: 'adopt', key: 'own-a:arm64', outcome: 'verified' },
      {
        action: 'adopt',
        key: 'own-b:arm64',
        outcome: 'verified',
        reason: expect.stringContaining('Selected by base, more.'),
      },
    ],
  });
  expect(await plan()).toMatchObject({ planId: null, steps: [{ action: null }, { action: null }] });
  // One group is enough to keep a package, and a broken declaration never drops one.
  declare({ base: ['own-a'], more: ['own-b'] });
  expect((await plan()).steps).toMatchObject([
    { action: null, reason: 'Selected by base.' },
    { action: null, reason: 'Selected by more.' },
  ]);
  declare({ base: ['Not A Name'] });
  expect(await plan()).toMatchObject({ planId: null, steps: [] });
  expect(await plan(true)).toMatchObject({ planId: null, steps: [] });
  writeFileSync(join(w.fleet, 'fleet.json'), '{');
  await expect(plan()).rejects.toThrow();
  // Without a selection an uninstall is due, which root has not approved. A handback needs no root.
  declare({ base: ['own-a'] });
  expect(await plan()).toMatchObject({
    planId: null,
    reason: expect.stringContaining('not approved'),
    steps: [{ action: null }, { action: 'uninstall', key: 'own-b:arm64', privileged: true }],
  });
  expect(await apply(true)).toMatchObject({
    outcome: 'verified',
    steps: [{ action: 'hand-back', key: 'own-b:arm64', outcome: 'verified' }],
  });
  expect((await plan()).steps).toMatchObject([{ action: null, key: 'own-a:arm64' }]);
  expect(await must('apt-mark showauto | sort')).toBe(marks);
  expect(await database()).toBe(untouched);
  expect(await native()).toEqual({ log: [], unfinished: [] });
  note('packages are adopted and handed back without root, and dpkg did nothing');

  // Work that waits for the Node adopts what was reviewed, and nothing else.
  const adoptAfter = async (change: string) => {
    declare({ base: ['own-a', 'own-b'] });
    const { planId } = await plan();
    await must('systemctl stop handspike-agent');
    await status('disconnected');
    expect((await applyPlan(w.state, 'apt', planId!)).outcome).toBe('owed');
    await must(`${change}; systemctl start handspike-agent`);
    return ended();
  };
  expect(
    await adoptAfter('deb own-b 2.0 all; index; apt-get install -y -q own-b >/dev/null'),
  ).toMatchObject({ needsReview: true, outcome: 'stale', steps: [{ outcome: 'unattempted' }] });
  expect(await adoptAfter('true')).toMatchObject({
    outcome: 'verified',
    steps: [{ action: 'adopt', after: { version: '2.0' }, key: 'own-b:arm64' }],
  });
  // A handback is the way out while dpkg has unfinished work.
  await must('dpkg --unpack /srv/repo/pool/own-a_1.0_arm64.deb >/dev/null');
  declare({ base: [] });
  expect(await plan()).toMatchObject({ planId: null, reason: expect.stringContaining('own-a') });
  expect(await apply(true)).toMatchObject({
    outcome: 'verified',
    steps: [{ action: 'hand-back' }, { action: 'hand-back' }],
  });
  await must('dpkg --configure -a >/dev/null');
  managed.clear();
  note('owed adoptions run only as reviewed, and a handback works beside unfinished work');

  /** The states of packages in dpkg, without those that it does not know. */
  const states = async (...names: string[]) =>
    (
      await must(
        `dpkg-query -W ${fields('<Package> <db:Status-Status>')} ${names.join(' ')} 2>/dev/null || true`,
      )
    ).split('\n');
  /** What a dropped selection does, with packages that no other case uses. */
  async function uninstalls() {
    const others = [...managed];
    const only = (base: string[], more: string[] = []) =>
      declare({ base: [...others, ...base], more });
    // This Node purges by default, which would delete the configuration too.
    await must(String.raw`mkdir -p /srv/files/un-app-1.0/{etc,DEBIAN}; echo x > /srv/files/un-app-1.0/etc/un-app; echo /etc/un-app > /srv/files/un-app-1.0/DEBIAN/conffiles
echo 'APT::Get::Purge "true"; Binary::apt-get::APT::Get::Purge "true";' > /etc/apt/apt.conf.d/97purge
deb un-lib 1.0 arm64; deb un-app 1.0 arm64 'Depends: un-lib\n'; deb un-both 1.0 arm64; deb un-next 1.0 arm64; index`);
    only(['un-app', 'un-both'], ['un-both']);
    expect((await apply()).outcome).toBe('verified');
    await native();
    only([], ['un-both', 'un-next']);
    expect(await apply()).toMatchObject({
      outcome: 'verified',
      steps: [
        { action: 'install', key: 'un-next:arm64' },
        { action: 'uninstall', after: { status: 'config-files' }, key: 'un-app:arm64' },
      ],
    });
    expect(await native()).toEqual({
      log: ['install un-next:arm64 <none> 1.0', 'remove un-app:arm64 1.0 <none>'],
      unfinished: [],
    });
    expect(await must('cat /etc/un-app; rm /etc/apt/apt.conf.d/97purge')).toBe('x');
    expect(await states('un-app', 'un-both', 'un-lib')).toEqual([
      'un-app config-files',
      'un-both installed',
      'un-lib installed',
    ]);
    note('a dropped package is uninstalled beside an install, and its configuration stays');

    // Each of these would remove more than the review asked for. A handback is the way out.
    await must(String.raw`deb un-base 1.0 arm64; deb un-user 1.0 arm64 'Depends: un-base\n'; index; apt-get install -y -q un-user >/dev/null
echo 'APT::Get::AutomaticRemove "true";' > /etc/apt/apt.conf.d/97auto`);
    only([]);
    expect(await plan()).toMatchObject({
      planId: null,
      steps: expect.arrayContaining([
        expect.objectContaining({ action: 'remove', key: 'un-lib:arm64' }),
      ]),
    });
    await must('rm /etc/apt/apt.conf.d/97auto');
    only(['un-base', 'apt', 'e2fsprogs'], ['un-both', 'un-next']);
    expect((await apply()).outcome).toBe('verified');
    only(['apt', 'e2fsprogs'], ['un-both', 'un-next']);
    expect(await plan()).toMatchObject({
      planId: null,
      reason: 'Apt would remove un-user:arm64, which no group selects.',
    });
    only(['un-base'], ['un-both', 'un-next']);
    expect(await plan()).toMatchObject({
      planId: null,
      reason: expect.stringMatching(
        /remove apt:arm64, which is essential; remove e2fsprogs:arm64, which is essential/u,
      ),
    });
    // These settings make apt hide its warning or stop before it simulates.
    await must(
      `echo 'APT::Get::Download-Only "true"; APT::Get::Assume-Yes "true"; quiet "2";' > /etc/apt/apt.conf.d/97quiet`,
    );
    expect(await plan()).toMatchObject({
      planId: null,
      reason: expect.stringContaining('remove apt:arm64, which is essential'),
      steps: expect.arrayContaining([
        expect.objectContaining({ action: 'uninstall', key: 'apt:arm64' }),
      ]),
    });
    await must('rm /etc/apt/apt.conf.d/97quiet');
    only([], ['un-both', 'un-next']);
    expect((await apply(true)).steps.map(({ action, key }) => `${action} ${key}`)).toEqual([
      'hand-back apt:arm64',
      'hand-back e2fsprogs:arm64',
      'hand-back un-base:arm64',
    ]);
    note('what apt protects, needs or would clean up stops the plan, and can be handed back');

    // Removing one of two alternatives installs the other one, which the review shows.
    await must(
      String.raw`deb un-x 1.0 arm64; deb un-y 1.0 arm64; deb un-either 1.0 arm64 'Depends: un-x | un-y\n'; index; apt-get install -y -q un-either >/dev/null`,
    );
    only(['un-x']);
    // The two packages that lost their group go in the same apply.
    expect((await apply()).steps.map(({ action, key }) => `${action} ${key}`)).toEqual([
      'adopt un-x:arm64',
      'uninstall un-both:arm64',
      'uninstall un-next:arm64',
    ]);
    only([]);
    expect(await apply()).toMatchObject({
      outcome: 'verified',
      steps: [
        { action: 'uninstall', key: 'un-x:arm64' },
        { action: 'install', key: 'un-y:arm64' },
      ],
    });

    // Another package starts to need it while apt waits for the lock.
    await must(
      String.raw`deb un-late 1.0 arm64; deb un-needs 1.0 arm64 'Depends: un-late\n'; index`,
    );
    only(['un-late']);
    expect((await apply()).outcome).toBe('verified');
    only([]);
    await race('dpkg -i /srv/repo/pool/un-needs_1.0_arm64.deb');
    expect(await apply()).toMatchObject({
      needsReview: true,
      outcome: 'stale',
      reason: expect.stringContaining('remove un-needs:arm64'),
    });
    expect(await states('un-late', 'un-needs')).toEqual([
      'un-late installed',
      'un-needs installed',
    ]);
    await must('dpkg --purge un-needs >/dev/null');
    expect((await apply()).outcome).toBe('verified');
    note('an uninstall that would now take another package is refused under the lock');

    // The same version becomes protected meanwhile, on a Node that lets apt remove such packages.
    await must(String.raw`deb un-guard 1.0 arm64 'Important: yes\n'; mv /srv/repo/pool/un-guard_1.0_arm64.deb /srv/un-guard.deb; deb un-guard 1.0 arm64; index
echo 'APT::Get::allow-remove-essential "true"; APT::Get::Force-Yes "true";' > /etc/apt/apt.conf.d/97allow`);
    only(['un-guard']);
    expect((await apply()).outcome).toBe('verified');
    only([]);
    await race('dpkg -i /srv/un-guard.deb');
    expect(await apply()).toMatchObject({
      needsReview: true,
      outcome: 'stale',
      reason: expect.stringContaining('remove un-guard:arm64, which is essential'),
    });
    expect(await states('un-guard')).toEqual(['un-guard installed']);
    expect((await apply(true)).outcome).toBe('verified');
    await must('rm /etc/apt/apt.conf.d/97allow');
    note('a package that apt protects since the review stays, whatever the Node allows');

    // One package refuses to go, and another one breaks on the way.
    await must(String.raw`mkdir -p /srv/files/un-{pre,post}-1.0/DEBIAN
for s in pre post; do printf '#!/bin/sh\n[ ! -e /srv/out/stuck ]\n' > /srv/files/un-$s-1.0/DEBIAN/$s"rm"; chmod 755 /srv/files/un-$s-1.0/DEBIAN/$s"rm"; deb un-$s 1.0 arm64; done; index; touch /srv/out/stuck`);
    only(['un-pre', 'un-post']);
    expect((await apply()).outcome).toBe('verified');
    only([]);
    expect(await apply()).toMatchObject({
      outcome: 'failed',
      steps: [
        {
          key: 'un-post:arm64',
          outcome: 'failed',
          reasonForOutcome: expect.stringContaining('dpkg left this package'),
        },
        {
          key: 'un-pre:arm64',
          outcome: 'failed',
          reasonForOutcome: 'Apt did not change this package.',
        },
      ],
    });
    expect(await plan()).toMatchObject({
      planId: null,
      reason: expect.stringContaining('un-post'),
    });
    await must('rm /srv/out/stuck; dpkg --remove --force-remove-reinstreq un-post >/dev/null 2>&1');
    expect((await apply()).steps.map(({ action, key }) => `${action} ${key}`)).toEqual([
      'release un-post:arm64',
      'uninstall un-pre:arm64',
    ]);
    note('a failed uninstall keeps its record until the package is gone');

    // Work for an absent Node uninstalls what was reviewed, also when the Agent restarts meanwhile.
    await must(String.raw`mkdir -p /srv/files/un-away-{1,2}.0/DEBIAN; rm -f /srv/out/go
for v in 1 2; do printf '#!/bin/sh\n[ "$1" = remove ] || exit 0\ntouch /srv/out/leaving\nwhile [ ! -e /srv/out/go ]; do sleep 0.1; done\n' > /srv/files/un-away-$v.0/DEBIAN/prerm; chmod 755 /srv/files/un-away-$v.0/DEBIAN/prerm; done
deb un-away 1.0 arm64; index`);
    only(['un-away']);
    expect((await apply()).outcome).toBe('verified');
    only([]);
    const removeAfter = async (change: string) => {
      const { planId } = await plan();
      await must('systemctl stop handspike-agent');
      await status('disconnected');
      expect((await applyPlan(w.state, 'apt', planId!)).outcome).toBe('owed');
      await must(`${change}; systemctl start handspike-agent`);
    };
    await removeAfter('deb un-away 2.0 arm64; index; apt-get install -y -q un-away >/dev/null');
    expect(await ended()).toMatchObject({ needsReview: true, outcome: 'stale' });
    expect(await states('un-away')).toEqual(['un-away installed']);
    await removeAfter('true');
    await expect
      .poll(async () => must('ls /srv/out/leaving 2>/dev/null || true'), { timeout: 20_000 })
      .toBe('/srv/out/leaving');
    await must('systemctl restart handspike-agent; touch /srv/out/go');
    expect(await ended()).toMatchObject({
      outcome: 'verified',
      steps: [{ action: 'uninstall', key: 'un-away:arm64', outcome: 'verified' }],
    });
    await must('rm /srv/out/go');
    note('an owed uninstall runs only as reviewed, and once');

    managed.clear();
    for (const name of others) {
      managed.add(name);
    }
    select();
    expect((await plan()).steps.every((step) => step.action === null)).toBe(true);
    await must(': > /srv/out/config');
    await native();
  }

  const missing = await (async () => {
    await must('deb ok-a 1.0 arm64; index');
    select('ok-a');
    return plan();
  })();
  expect(missing).toMatchObject({
    planId: null,
    reason: expect.stringContaining(bundle),
    steps: [{ action: 'install', privileged: true }],
  });
  const approve = async (...actions: string[]) =>
    must(
      `/usr/local/bin/handspike-agent approve apt --bundle ${bundle} ${actions.map((a) => `--action ${a}`).join(' ')}`,
    );
  // Beside an install, an adoption runs as root too and needs its own approval.
  await approve('install', 'upgrade');
  select('ok-a', 'own-a');
  expect(await plan()).toMatchObject({ planId: null, reason: expect.stringContaining('adopt') });
  await approve('adopt', 'install', 'release', 'uninstall', 'upgrade');

  // An approved install with a new dependency, a name that ends in a suffix of apt, and an upgrade.
  await must(`deb ok-lib 1.0 all; deb ok-tool 1.0 arm64; deb ok++ 1.0 arm64; index
apt-get install -y -q ok-tool >/dev/null; deb ok-tool 2.0 arm64; deb ok-a 1.1 arm64 'Depends: ok-lib\\n'; index; : > /srv/out/config
echo 'DPkg::Pre-Install-Pkgs:: "echo site-hook >> /srv/out/config";' > /etc/apt/apt.conf.d/98lab`);
  await native();
  select('ok-a', 'ok++', 'ok-tool', 'own-a');
  // A hook of the Node that runs after the check stops apt, so the adoption does not count either.
  await must(`echo 'DPkg::Pre-Install-Pkgs:: "/bin/false";' > /etc/apt/apt.conf.d/99refuse`);
  const intact = await database();
  const refused = await apply();
  expect(refused.outcome).toBe('failed');
  expect(refused.steps.map((step) => step.outcome)).toEqual(refused.steps.map(() => 'failed'));
  expect(await native()).toEqual({ log: [], unfinished: [] });
  expect(await database()).toBe(intact);
  await must('rm /etc/apt/apt.conf.d/99refuse; : > /srv/out/config');
  note('a hook that stops apt after the check leaves every record as it was');
  const good = await apply();
  expect(good).toMatchObject({
    outcome: 'verified',
    steps: [
      { action: 'install', key: 'ok++:arm64', outcome: 'verified' },
      { action: 'install', key: 'ok-a:arm64', outcome: 'verified' },
      { action: 'upgrade', key: 'ok-tool:arm64', outcome: 'verified' },
      { action: 'adopt', key: 'own-a:arm64', outcome: 'verified' },
      { action: 'install', key: 'ok-lib:arm64', outcome: 'verified' },
    ],
  });
  expect(await native()).toEqual({
    log: [
      'install ok++:arm64 <none> 1.0',
      'install ok-a:arm64 <none> 1.1',
      'install ok-lib:all <none> 1.0',
      'upgrade ok-tool:arm64 1.0 2.0',
    ],
    unfinished: [],
  });
  // The hooks of the Node still run, and nothing is left to do.
  expect(await must('sort -u /srv/out/config')).toBe(
    ['ok++ 1.0', 'ok-a 1.1', 'ok-lib 1.0', 'ok-tool 2.0', 'site-hook'].join('\n'),
  );
  expect((await plan()).steps.every((step) => step.action === null)).toBe(true);
  note('an approved install with a new dependency matches the log of dpkg');

  await must(
    `deb ok-new 1.0 arm64; deb ok-tool 3.0 arm64 'Depends: ok-new\\n'; index; : > /srv/out/config`,
  );
  select();
  expect(await apply()).toMatchObject({
    outcome: 'verified',
    steps: [
      { action: 'upgrade', key: 'ok-tool:arm64', proposed: { version: '3.0' } },
      {
        action: 'install',
        key: 'ok-new:arm64',
        reason: expect.stringContaining('It stays unmanaged.'),
      },
    ],
  });
  note('an upgrade shows and installs the new library that it needs');

  /** Run a command under the lock of dpkg, after the recipe has planned and while its apt waits. */
  const race = async (change: string) => {
    await must(`rm -f /run/race /srv/out/race
cat > /srv/change <<'SH'\n${change}\nSH\nsystemd-run -q --collect race 'bash -e /srv/change'`);
    await expect
      .poll(async () => must('ls /run/race 2>/dev/null || true'), { timeout: 10_000 })
      .toBe('/run/race');
  };
  await uninstalls();

  // Differences that appear after the last plan on the Node, while apt waits for the lock. The hooks
  // of the Node stay, and one of them runs the configuration script of every new package.
  const dropHooks = '/etc/apt/apt.conf.d/99lab';
  const races: {
    change: string;
    name: string;
    /** Undo it, so that the next case starts clean. */
    after?: string;
    before?: string;
    outcome?: string;
    reason: RegExp;
  }[] = [
    {
      after: `rm ${dropHooks}`,
      before: `echo '#clear DPkg::Pre-Install-Pkgs;' > ${dropHooks}`,
      change: `deb dep 2.0 arm64 'Conflicts: bystander\\n'; index`,
      name: 'an extra removal, on a Node that drops all hooks',
      reason: /remove bystander:arm64/u,
    },
    {
      before:
        'deb lib 1.0 arm64; index; apt-get install -y -q lib >/dev/null; deb lib 2.0 arm64; index',
      change: `deb dep 2.0 arm64 'Depends: lib (>= 2)\\n'; index`,
      name: 'an upgrade of an undeclared package',
      reason: /change lib:arm64 from 1\.0 to 2\.0/u,
    },
    {
      before: `deb alt-a 1.0 arm64; deb alt-b 1.0 arm64; deb app 1.0 arm64 'Depends: dep, alt-a | alt-b\\n'; index`,
      change: 'rm /srv/repo/pool/alt-a_*; index',
      name: 'a replacement for a dependency',
      reason: /install alt-b:arm64 1\.0/u,
    },
    {
      before: `deb foreign 1.0 armhf 'Multi-Arch: same\\n'; index`,
      change: `deb dep 2.0 arm64 'Depends: foreign:armhf\\n'; index`,
      name: 'a package of a foreign architecture',
      reason: /install foreign:armhf 1\.0/u,
    },
    {
      after: 'dpkg --purge other >/dev/null',
      before: 'deb other 1.0 arm64; index',
      change: 'dpkg --unpack /srv/repo/pool/other_1.0_arm64.deb',
      name: 'unfinished work of another package',
      reason: /unfinished work since the review: other:arm64 \(unpacked\)/u,
    },
    {
      after: 'dpkg --configure -a >/dev/null',
      before: `mkdir -p /srv/files/waits-1.0/DEBIAN; echo 'interest-noawait /srv/lab' > /srv/files/waits-1.0/DEBIAN/triggers; deb waits 1.0 arm64; index; apt-get install -y -q waits >/dev/null`,
      change: 'dpkg-trigger --by-package=bystander /srv/lab',
      name: 'a package that waits for a trigger',
      reason: /waits:arm64 \(triggers-pending\)/u,
    },
    {
      after: 'apt-mark unhold tool >/dev/null',
      before:
        'deb tool 1.0 arm64; index; apt-get install -y -q tool >/dev/null; deb tool 2.0 arm64; index',
      change: 'apt-mark hold tool',
      name: 'a new hold',
      reason: /Changed on the Node since the review: tool:arm64/u,
    },
    {
      after: 'rm /var/lib/dpkg/updates/0001',
      change: 'touch /var/lib/dpkg/updates/0001',
      name: 'an interrupted dpkg',
      outcome: 'refused',
      reason: /was interrupted/u,
    },
    {
      change: 'rm /srv/repo/pool/app_*',
      name: 'a failed download',
      outcome: 'refused',
      reason: /did not start the change/u,
    },
    {
      after: 'rm /etc/apt/apt.conf.d/97lab',
      change: `echo 'APT::Get::Download-Only "true";' > /etc/apt/apt.conf.d/97lab`,
      name: 'a site that only downloads',
      outcome: 'refused',
      reason: /did not start the change/u,
    },
  ];
  // Apt reads its configuration before it waits, so that one is there from the start.
  const early = new Set(['a site that only downloads']);
  const seen: object[] = [];
  const wanted: object[] = [];
  for (const {
    after = 'true',
    before = 'true',
    change,
    name,
    outcome = 'stale',
    reason,
  } of races) {
    const selected = name === 'a new hold' ? ['app', 'tool'] : ['app'];
    // eslint-disable-next-line no-await-in-loop
    await must(`rm -f /srv/repo/pool/{app,dep,lib,alt-a,alt-b}_*; deb dep 1.0 arm64; deb app 1.0 arm64 'Depends: dep\\n'; ${before}; index
: > /srv/out/config`);
    // eslint-disable-next-line no-await-in-loop
    await (early.has(name) ? must(change) : race(change));
    select(...selected);
    // eslint-disable-next-line no-await-in-loop
    await native();
    // eslint-disable-next-line no-await-in-loop
    const known = await database();
    // eslint-disable-next-line no-await-in-loop
    const attempt = await apply();
    // Only the change of the test itself is in the log of dpkg.
    // eslint-disable-next-line no-await-in-loop
    const { log } = await native();
    // eslint-disable-next-line no-await-in-loop
    const scripts = await must('cat /srv/out/config');
    // eslint-disable-next-line no-await-in-loop
    const files = await must('ls -d /var/lib/handspike-apt-* 2>/dev/null || true');
    const quiet = [
      'an extra removal, on a Node that drops all hooks',
      'a replacement for a dependency',
      'a failed download',
    ];
    // eslint-disable-next-line no-await-in-loop
    const kept = !quiet.includes(name) || (await database()) === known;
    // eslint-disable-next-line no-await-in-loop
    await must(after);
    seen.push({
      acted: attempt.steps.filter((step) => step.outcome !== 'unattempted').length,
      files,
      kept,
      log: log.filter((line) => !line.includes(' other:')),
      name,
      needsReview: attempt.needsReview ?? false,
      outcome: attempt.outcome,
      reason: attempt.reason,
      scripts,
    });
    wanted.push({
      acted: 0,
      files: '',
      kept: true,
      log: [],
      name,
      needsReview: outcome === 'stale',
      outcome,
      reason: expect.stringMatching(reason),
      scripts: '',
    });
    note(`refused: ${name} · ${attempt.reason}`);
  }

  expect(seen).toEqual(wanted);

  // dpkg removes a package by itself once other packages have all its paths, and tells apt nothing.
  // `path package version file...` adds files to a package. Each package also has its own folder.
  await must(String.raw`cat > /usr/local/sbin/path <<'X'
#!/bin/bash
set -e; t=/srv/files/$1-$2; shift 2; for f in "$@"; do mkdir -p $t/$(dirname $f); echo x > $t/$f; done
X
chmod 755 /usr/local/sbin/path; mkdir -p /srv/files/common-1.0/usr/share/common /srv/files/shares-1.0/usr/share/common /srv/files/folder-1.0/usr/share/folder-own
deb common 1.0 arm64; for p in plain held twice shares grown kept folder; do path $p 1.0 usr/share/$p-data/a; deb $p 1.0 arm64; done
deb grows 1.0 arm64; index; apt-get install -y -q common plain held twice shares grown kept folder grows >/dev/null; apt-mark hold held >/dev/null
path t-plain 1.0 usr/share/plain-data/a usr/share/plain-arm64/version; deb t-plain 1.0 arm64 'Replaces: plain\n'
path t-held 1.0 usr/share/held-data/a usr/share/held-arm64/version; deb t-held 1.0 arm64 'Replaces: held\n'
path t-managed 1.0 usr/share/ok-tool-arm64/version; deb t-managed 1.0 arm64 'Replaces: ok-tool\n'
path t-one 1.0 usr/share/twice-data/a; deb t-one 1.0 arm64 'Replaces: twice\nDepends: t-two\n'
path t-two 1.0 usr/share/twice-arm64/version; deb t-two 1.0 arm64 'Replaces: twice\n'
path t-shares 1.0 usr/share/shares-data/a usr/share/shares-arm64/version; deb t-shares 1.0 arm64 'Replaces: shares\n'
path grows 2.0 usr/share/grown-data/a usr/share/grown-arm64/version; deb grows 2.0 arm64 'Replaces: grown\n'
path t-kept 1.0 usr/share/kept-data/a; deb t-kept 1.0 arm64 'Replaces: kept\n'
path t-folder 1.0 usr/share/folder-data/a usr/share/folder-arm64/version; deb t-folder 1.0 arm64 'Replaces: folder\n'; index`);
  const removals: Record<string, string> = {
    grows: 'grown',
    't-held': 'held',
    't-managed': 'ok-tool',
    't-one': 'twice',
    't-plain': 'plain',
    't-shares': 'shares',
  };
  for (const [taker, old] of Object.entries(removals)) {
    select(taker);
    // eslint-disable-next-line no-await-in-loop
    const known = await database();
    // eslint-disable-next-line no-await-in-loop
    const attempt = await apply();
    expect(attempt, taker).toMatchObject({
      outcome: 'refused',
      reason: expect.stringContaining(`dpkg could remove ${old}:arm64 by itself`),
    });
    expect(attempt.needsReview, taker).toBeUndefined();
    // eslint-disable-next-line no-await-in-loop
    expect(await database(), taker).toBe(known);
  }
  // Dropping the managed package lets one apply remove it and install the one that takes over.
  managed.delete('ok-tool');
  select('t-managed');
  expect(
    (await apply()).steps.map(({ action, key, outcome }) => `${action} ${key} ${outcome}`),
  ).toEqual(['install t-managed:arm64 verified', 'uninstall ok-tool:arm64 verified']);
  select('t-kept', 't-folder');
  expect(await apply()).toMatchObject({
    outcome: 'verified',
    steps: [{ key: 't-folder:arm64' }, { key: 't-kept:arm64' }],
  });
  expect(
    await must(`dpkg-query -W ${fields('<Package> <db:Status-Status>')} kept folder held | sort`),
  ).toBe('folder installed\nheld installed\nkept installed');
  note('a package that dpkg could remove stops the change, and one with a path left stays');

  // The trigger of another package fails, and a hook that the Node sets for apt-get alone still runs.
  await must(String.raw`mkdir -p /srv/files/trig-1.0/DEBIAN
echo 'interest-noawait /usr/share/lab-trig' > /srv/files/trig-1.0/DEBIAN/triggers
printf '#!/bin/sh\n[ "$1" != triggered ]\n' > /srv/post/trig; deb trig 1.0 arm64
path fires 1.0 usr/share/lab-trig/f; deb fires 1.0 arm64; index; apt-get install -y -q trig >/dev/null
echo 'Binary::apt-get::DPkg::Pre-Install-Pkgs:: "echo scoped >> /srv/out/scoped; cat >/dev/null";' > /etc/apt/apt.conf.d/96lab
: > /srv/out/scoped`);
  select('fires');
  expect(await apply()).toMatchObject({
    outcome: 'partial',
    reason: expect.stringContaining('trig:arm64 (half-configured)'),
    steps: [{ key: 'fires:arm64', outcome: 'verified' }],
  });
  expect(await must('cat /srv/out/scoped; rm /etc/apt/apt.conf.d/96lab')).toBe('scoped');
  await must('dpkg --purge --force-all trig >/dev/null');
  note('a broken trigger of another package makes the attempt partial');

  // A lock that another tool keeps for longer than the recipe waits.
  await must(`rm -f /srv/repo/pool/{app,dep}_* /run/busy; deb app 1.0 arm64; index
systemd-run -q --collect --unit=busy python3 -c "import fcntl,time; f=open('/var/lib/dpkg/lock-frontend','w'); fcntl.lockf(f,fcntl.LOCK_EX); open('/run/busy','w'); time.sleep(300)"`);
  await expect
    .poll(async () => must('ls /run/busy || true'), { timeout: 10_000 })
    .toBe('/run/busy');
  select('app');
  const asked = performance.now();
  const busy = await apply();
  const waited = (performance.now() - asked) / 1000;
  expect(waited).toBeGreaterThan(55);
  expect(waited).toBeLessThan(80);
  expect(busy).toMatchObject({
    outcome: 'refused',
    reason: expect.stringContaining('Another package tool'),
  });
  expect(busy.needsReview).toBeUndefined();
  await must('systemctl stop busy');
  note(`refused: a busy lock after ${Math.round(waited)} s · ${busy.reason}`);

  // One script fails in the middle, and an edited configuration file stays.
  await must(String.raw`mkdir -p /srv/files/mid-a-{1,2}.0/{etc,DEBIAN}
for v in 1 2; do echo "shipped $v" > /srv/files/mid-a-$v.0/etc/mid-a; echo /etc/mid-a > /srv/files/mid-a-$v.0/DEBIAN/conffiles; done
deb mid-a 1.0 arm64; index; apt-get install -y -q mid-a >/dev/null; echo mine > /etc/mid-a; deb mid-a 2.0 arm64
printf '#!/bin/sh\n[ "$1" != configure ]\n' > /srv/post/mid-b; deb mid-b 1.0 arm64; deb mid-c 1.0 arm64; index`);
  await native();
  select('mid-a', 'mid-b', 'mid-c');
  const partial = await apply();
  expect(partial).toMatchObject({
    outcome: 'partial',
    steps: [
      { action: 'upgrade', key: 'mid-a:arm64', outcome: 'verified' },
      {
        key: 'mid-b:arm64',
        outcome: 'failed',
        reasonForOutcome: expect.stringContaining('half-configured'),
      },
      { key: 'mid-c:arm64', outcome: 'verified' },
    ],
  });
  expect(await native()).toMatchObject({ unfinished: ['mid-b:arm64 iF'] });
  expect(await must('cat /etc/mid-a /etc/mid-a.dpkg-dist')).toBe('mine\nshipped 2');
  expect(await plan()).toMatchObject({
    planId: null,
    reason: expect.stringContaining('mid-b:arm64 (half-configured)'),
  });
  await must('dpkg --purge mid-b >/dev/null');
  note('a failure in the middle is recorded per package, and an edited file stays');

  // The Agent restarts while a package script runs. Then the same for work owed to an absent Node.
  await must(String.raw`printf '#!/bin/sh\n[ "$1" = configure ] || exit 0\ntouch /srv/out/slow\nwhile [ ! -e /srv/out/go ]; do sleep 0.1; done\n' > /srv/post/slow
deb slow 1.0 arm64; deb after 1.0 arm64 'Depends: slow\n'; index`);
  select('after');
  const slow = async () =>
    expect
      .poll(async () => must('ls /srv/out/slow 2>/dev/null || true'), { timeout: 20_000 })
      .toBe('/srv/out/slow');
  const interrupted = apply();
  await slow();
  await must('systemctl restart handspike-agent');
  expect((await interrupted).outcome).toBe('owed');
  await status('connected');
  await must('touch /srv/out/go');
  expect(await ended()).toMatchObject({
    outcome: 'verified',
    steps: [{ key: 'after:arm64' }, { key: 'slow:arm64' }],
  });
  await must('deb away 1.0 arm64; index');
  select('away');
  const { planId } = await plan();
  await must('systemctl stop handspike-agent');
  await status('disconnected');
  expect((await applyPlan(w.state, 'apt', planId!)).outcome).toBe('owed');
  await must('systemctl start handspike-agent');
  expect(await ended()).toMatchObject({ outcome: 'verified', steps: [{ key: 'away:arm64' }] });
  note('a restarted Agent reports the transaction, and owed work runs as reviewed');

  // Apt is killed while dpkg works. The result waits for dpkg and tells what it left.
  await must(
    `dpkg --purge after slow >/dev/null; rm -f /srv/out/go /srv/out/slow; : > /var/log/dpkg.log`,
  );
  select('after');
  const killed = apply();
  await slow();
  await must('pkill -KILL -x apt-get; sleep 1');
  expect((await last()).outcome).toBe('owed');
  await must('touch /srv/out/go');
  const left = await killed;
  const state = await must(`dpkg-query -W ${fields('<Package> <db:Status-Status>')} after slow`);
  expect(state).not.toBe('after installed\nslow installed');
  expect(left.steps.map((step) => step.outcome === 'verified')).toEqual(
    state.split('\n').map((line) => line.endsWith(' installed')),
  );
  await must('dpkg --configure -a >/dev/null');
  note(`apt was killed: ${left.outcome} · ${state.replace('\n', ', ')}`);

  // A library that a service uses. Only the default of the Node decides whether it restarts.
  await must(String.raw`Z=$(ls /usr/lib/*/libz.so.1.* | head -1); for v in 1 2; do mkdir -p /srv/files/used-$v.0/usr/lib/lab; cp $Z /srv/files/used-$v.0/usr/lib/lab/libused.so; deb used $v.0 arm64; [ $v = 2 ] || { index; apt-get install -y -q used >/dev/null; }; done; index
printf '[Service]\nExecStart=/usr/bin/python3 -c "import ctypes,time; ctypes.CDLL(\x27/usr/lib/lab/libused.so\x27); time.sleep(1e6)"\n' > /etc/systemd/system/lab-user.service
systemctl daemon-reload; systemctl start lab-user; sleep 1`);
  const service = async () => must('systemctl show -p MainPID --value lab-user');
  const process_ = await service();
  select('used');
  expect((await apply()).outcome).toBe('verified');
  const restarted = (await service()) !== process_;
  // Ubuntu ships needrestart, and Debian does not.
  expect(restarted).toBe(machine.kind === 'ubuntu');
  note(`a service that uses the upgraded library ${restarted ? 'restarted' : 'kept running'}`);

  // A recipe that is gone removes nothing. One that no longer targets the Node is withdrawn there.
  const full = await database();
  writeFileSync(join(w.fleet, 'fleet.json'), JSON.stringify({ nodes: {}, recipes: {} }));
  await expect(plan()).rejects.toThrow();
  declare({ base: ['Not A Name'] });
  expect(await plan()).toMatchObject({ planId: null, steps: [] });
  expect(await database()).toBe(full);
  declare({ base: ['bystander'] }, { tagsAny: ['nobody'] });
  expect((await plan()).withdrawal).toBe(true);
  const withdrawn = await apply();
  expect(withdrawn.outcome).toBe('verified');
  expect(withdrawn.steps.filter(({ action }) => !/^(?:release|uninstall)$/u.test(action!))).toEqual(
    [],
  );
  // Nothing is managed there any more, so the recipe has no work for this Node.
  expect((await planChanges(w.state, 'apt')).entries).toEqual([]);
  expect(await states('bystander', 'used')).toEqual(['bystander installed']);
  note('a withdrawal uninstalls what is managed and nothing else');
}

test.runIf(enabled)(
  'apt runs the reviewed transaction or changes nothing, on Debian and Ubuntu',
  async () => onGuests(prove),
  900_000,
);
