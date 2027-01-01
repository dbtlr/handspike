// A real machine whose packages the shipped apt recipe manages, with a repository made for the test.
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
import { processHandle } from '@loomcli/core';
import { expect, onTestFinished } from 'vite-plus/test';
import { z } from 'zod';

import { workspace } from './loopback.fixture.js';
import { guest, run } from './rig.fixture.js';

const root = resolve(import.meta.dirname, '../../..');

// `deb name version architecture [control lines]` makes a package, with a debconf script that leaves
// a trace and the postinst in /srv/post/<name>, if any. `index` publishes all of them. `race` holds
// the lock of dpkg until the recipe has planned and its apt waits, and then runs a command.
export const packageTools = String.raw`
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

/** Make the keys `old` and `new`. Run it before `packageTools`, because it can install GnuPG. */
export const signingKeys = String.raw`
systemctl disable --now apt-daily.timer apt-daily-upgrade.timer unattended-upgrades 2>/dev/null || true
if ! command -v gpg >/dev/null || ! command -v gpg-agent >/dev/null; then
  apt-get -qq update
  DEBIAN_FRONTEND=noninteractive apt-get -qq --no-install-recommends install -y gpg gpg-agent
fi
mkdir -m700 /srv/keys
for key in old new; do
  gpg --homedir /srv/keys --batch --pinentry-mode loopback --passphrase '' --quick-gen-key "$key@example.com" ed25519 sign 0
done`;
/** Serve `signed-tool` from a signed archive on loopback. `/srv/index` and `/srv/sign <key>` publish it again. */
export const signedArchive = String.raw`
deb signed-tool 1.0 arm64
mkdir -p /srv/signed/pool
mv /srv/repo/pool/signed-tool_1.0_arm64.deb /srv/signed/pool/
sed -e 's|/srv/repo|/srv/signed|g' -e 's/lab/any-version/g' -e '/^apt-get update/d' /usr/local/sbin/index > /srv/index
bash /srv/index
cat > /srv/sign <<'SH'
set -e
cd /srv/signed/dists/any-version
gpg --homedir /srv/keys --batch --yes --local-user "$1@example.com" --clearsign --output InRelease Release
SH
bash /srv/sign old
cat > /etc/systemd/system/publisher.service <<'UNIT'
[Service]
WorkingDirectory=/srv/signed
ExecStart=/usr/bin/python3 -m http.server 8042 --bind 127.0.0.1
UNIT
systemctl daemon-reload
systemctl start publisher`;

/** A format of dpkg-query, whose fields look like those of a template. */
export const fields = (text: string) =>
  `-f='${text.replaceAll('<', '${').replaceAll('>', '}')}\\n'`;

/** Copy the shipped recipes into a fleet folder. */
export const copyRecipes = (fleet: string) =>
  cpSync(join(root, 'examples/inventory/recipes'), join(fleet, 'recipes'), { recursive: true });

/** The digest of the apt recipe, as an operator prints it to approve it. */
export async function aptBundle(fleet: string) {
  const main = resolve(import.meta.dirname, '../../hub/src/main.ts');
  const program = processHandle().program[0]!;
  const { text } = await run([program, main, 'bundle', 'apt', '--fleet', fleet]);
  return z.object({ bundle: z.string() }).parse(JSON.parse(text)).bundle;
}

/** What dpkg itself recorded since the last call, and every package that is not plainly installed. */
export const nativeLog = (must: (script: string) => Promise<string>) => async () => {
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

/** Pair the machine with a Hub, install its Agent and give it the repository. Approve nothing. */
export async function aptNode(rig: Rig, machine: Machine, binary: Uint8Array) {
  const { install, must } = guest(rig, machine);
  const note = (text: string) => processHandle().stderr.write(`${machine.kind}: ${text}\n`);
  const w = workspace();
  copyRecipes(w.fleet);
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
    must(packageTools),
  ]);
  const status = async (wanted: string) =>
    expect
      .poll(async () => (await readStatus(w.state))[0]?.status, { timeout: 40_000 })
      .toBe(wanted);
  await status('connected');
  const bundle = await aptBundle(w.fleet);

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
  const native = nativeLog(must);
  await native();
  /** Everything that dpkg knows, to show that a refusal changed nothing. */
  const database = async () =>
    must(`dpkg-query -W ${fields('<Package>:<Architecture> <Status> <Version>')} | sha256sum`);

  /** The states of packages in dpkg, without those that it does not know. */
  const states = async (...names: string[]) =>
    (
      await must(
        `dpkg-query -W ${fields('<Package> <db:Status-Status>')} ${names.join(' ')} 2>/dev/null || true`,
      )
    ).split('\n');
  /** Run a command under the lock of dpkg, after the recipe has planned and while its apt waits. */
  const race = async (change: string) => {
    await must(`rm -f /run/race /srv/out/race
cat > /srv/change <<'SH'\n${change}\nSH\nsystemd-run -q --collect race 'bash -e /srv/change'`);
    await expect
      .poll(async () => must('ls /run/race 2>/dev/null || true'), { timeout: 10_000 })
      .toBe('/run/race');
  };
  return {
    acted,
    apply,
    bundle,
    database,
    declare,
    ended,
    last,
    managed,
    must,
    native,
    note,
    plan,
    race,
    select,
    states,
    status,
    w,
  };
}
