import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { applyPlan, runTask } from '@handspike/service/operator.js';
import type { Machine, Rig } from '@handspike/test-rig';
import { expect, test } from 'vite-plus/test';

import { aptNode } from './apt.rig.fixture.js';
import { guest, onGuests } from './rig.fixture.js';

const enabled = process.env.HANDSPIKE_RIG === '1';
const prepare = String.raw`
systemctl disable --now apt-daily.timer apt-daily-upgrade.timer unattended-upgrades 2>/dev/null || true
if ! command -v gpg >/dev/null || ! command -v gpg-agent >/dev/null; then
  apt-get -qq update
  DEBIAN_FRONTEND=noninteractive apt-get -qq --no-install-recommends install -y gpg gpg-agent
fi
mkdir -m700 /srv/keys
for key in old new; do
  gpg --homedir /srv/keys --batch --pinentry-mode loopback --passphrase '' --quick-gen-key "$key@example.com" ed25519 sign 0
done`;
const publish = String.raw`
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

async function prove(rig: Rig, machine: Machine, binary: Uint8Array) {
  await guest(rig, machine).must(prepare);
  const { must, w, apply, plan, bundle, status, ended, note, states } = await aptNode(
    rig,
    machine,
    binary,
  );
  await must(publish);
  const exportKey = async (name: string) =>
    must(`gpg --homedir /srv/keys --armor --export ${name}`);
  const old = await exportKey('old@example.com');
  const next = await exportKey('new@example.com');
  const both = await exportKey('');
  const fingerprint = async (name: string) =>
    must(
      `gpg --homedir /srv/keys --with-colons --list-keys ${name}@example.com 2>/dev/null | awk -F: '/^fpr:/{print $10;exit}'`,
    );
  const first = await fingerprint('old');
  const second = await fingerprint('new');
  const uri = 'http://127.0.0.1:8042';
  const file = '/etc/apt/sources.list.d/handspike-tools.sources';
  function select(keys: string, suite = 'any-version') {
    const sources = [
      { architectures: ['arm64', 'armhf'], components: ['main'], keys, name: 'tools', suite, uri },
    ];
    const groups = { base: { input: { packages: ['signed-tool'], sources } } };
    const nodes = { 'node-a': { account: 'builder', os: 'linux', tags: [] } };
    writeFileSync(
      join(w.fleet, 'fleet.json'),
      JSON.stringify({ nodes, recipes: { apt: { groups } } }),
    );
  }
  const digest = async () => must(`sha256sum ${file}`);
  const unrelated = async () =>
    must(
      'sha256sum /etc/apt/sources.list.d/lab.list /var/lib/apt/lists/*lab*Packages* /usr/share/keyrings/*.gpg',
    );
  const original = await unrelated();
  select(old);
  const unapproved = await plan();
  expect(unapproved, unapproved.reason).toMatchObject({
    planId: null,
    steps: [{ action: 'source' }],
  });
  await must(
    `handspike-agent approve apt --bundle ${bundle} --action source --action install --task update`,
  );
  await must(
    `echo 'deb [signed-by=/etc/apt/keyrings/vendor.asc] ${uri}/ any-version main' > /etc/apt/sources.list.d/vendor.list`,
  );
  expect(await plan()).toMatchObject({
    planId: null,
    reason: expect.stringContaining('already uses'),
  });
  // Apt uses the same Release file over HTTP and HTTPS.
  await must("sed -i 's|http:|https:|' /etc/apt/sources.list.d/vendor.list");
  expect(await plan()).toMatchObject({
    planId: null,
    reason: expect.stringContaining('already uses'),
  });
  await must(`test ! -e ${file} && test ! -d /var/lib/handspike-apt`);
  await must('mv /etc/apt/sources.list.d/vendor.list /srv/off/');
  // A flat archive can have exactly the Release file a conventional declaration uses.
  await must(
    `echo 'deb [signed-by=/etc/apt/keyrings/vendor.asc] ${uri}/dists/any-version/ /' > /etc/apt/sources.list.d/flat.list`,
  );
  expect(await plan()).toMatchObject({
    planId: null,
    reason: expect.stringContaining('already uses'),
  });
  await must(`test ! -e ${file} && test ! -d /var/lib/handspike-apt`);
  await must(`echo 'deb ${uri}/elsewhere/ /' > /etc/apt/sources.list.d/flat.list`);
  expect((await plan()).planId).not.toBeNull();
  await must('mv /etc/apt/sources.list.d/flat.list /srv/off/');
  await must('cp /etc/apt/sources.list.d/lab.list /etc/apt/sources.list.d/duplicate.list');
  const initial = await plan();
  expect(initial, initial.reason).toMatchObject({
    planId: expect.any(String),
    steps: [{ action: 'source', privileged: true, proposed: { added: [first] } }],
  });
  await must(`test ! -e ${file} && test ! -d /var/lib/handspike-apt`);
  note(JSON.stringify(initial.steps[0]));
  await must('systemctl stop handspike-agent');
  await status('disconnected');
  expect((await applyPlan(w.state, 'apt', initial.planId!)).outcome).toBe('owed');
  select(next);
  await must('systemctl start handspike-agent');
  expect(await ended()).toMatchObject({ needsReview: true });
  await must(`test ! -e ${file}`);
  note('an edited key on reconnect invalidated the first review');
  select(old, 'mistyped');
  expect(await apply()).toMatchObject({ steps: [{ action: 'source', outcome: 'failed' }] });
  select(next);
  expect(await apply()).toMatchObject({ steps: [{ action: 'source', outcome: 'failed' }] });
  const before = await digest();
  const run = (await runTask(w.state, 'apt', { input: {}, preview: false, task: 'update' }))
    .entries[0]!;
  expect(run.reason).toContain('source');
  expect(await digest()).toBe(before);
  select(old);
  // Interrupt the publisher once apt starts its refresh, after the source file is active.
  await must(
    `echo 'APT::Update::Pre-Invoke { "systemctl stop publisher"; };' > /etc/apt/apt.conf.d/98interrupt`,
  );
  expect(await apply()).toMatchObject({ steps: [{ action: 'source', outcome: 'failed' }] });
  await must('mv /etc/apt/apt.conf.d/98interrupt /srv/off/; systemctl start publisher');
  expect(await plan()).toMatchObject({
    steps: [
      {
        action: 'source',
        before: { active: { fingerprints: [first] }, pending: expect.any(String), verified: null },
      },
    ],
  });
  note('interrupted refresh needs a reviewed retry even with the reviewed file present');
  const added = await apply();
  expect(added, JSON.stringify(added)).toMatchObject({
    outcome: 'verified',
    steps: [{ action: 'source', outcome: 'verified' }],
  });
  // The signed repository has one arm64 package and explicitly publishes an empty armhf index.
  await must(`grep -Eq ' 0 main/binary-armhf/Packages$' /var/lib/apt/lists/127.0.0.1*InRelease
test -z "$(find /var/lib/apt/lists -name '127.0.0.1*binary-armhf_Packages*' -print -quit)"`);
  note('the signed zero-byte armhf index was omitted and the requested arm64 index was present');
  expect(await states('signed-tool')).toEqual(['']);
  expect(await plan()).toMatchObject({ steps: [{ action: 'install', key: 'signed-tool:arm64' }] });
  // Apt can report the managed entry only once on stdout, with the second path in a warning.
  await must(`cp ${file} /etc/apt/sources.list.d/zz-copy.sources`);
  expect(await plan()).toMatchObject({ planId: null, reason: expect.stringContaining('conflict') });
  await must('mv /etc/apt/sources.list.d/zz-copy.sources /srv/off/');
  await must('cmp /etc/apt/sources.list.d/lab.list /etc/apt/sources.list.d/duplicate.list');
  await must('mv /etc/apt/sources.list.d/duplicate.list /srv/off/');
  note(
    'the related flat entry and a managed duplicate blocked review, while unrelated entries allowed it',
  );
  const installed = await apply();
  expect(installed).toMatchObject({ outcome: 'verified', steps: [{ action: 'install' }] });
  note(JSON.stringify(installed.steps[0]));
  expect(await states('signed-tool')).toEqual(['signed-tool installed']);
  note(
    'bad suite and mismatched key blocked packages until a successful refresh and separate install review',
  );
  select(both);
  expect(await plan()).toMatchObject({ steps: [{ proposed: { added: [second], removed: [] } }] });
  expect((await apply()).outcome).toBe('verified');
  select(next);
  expect(await apply()).toMatchObject({ steps: [{ action: 'source', outcome: 'failed' }] });
  select(next, 'changed');
  expect((await plan()).planId).toBeNull();
  select(next);
  await must('bash /srv/sign new');
  expect((await apply()).outcome).toBe('verified');
  expect(await unrelated()).toBe(original);
  expect(await plan()).toMatchObject({
    planId: null,
    steps: [{ action: null, key: 'signed-tool:arm64' }],
  });
  const preview = (await runTask(w.state, 'apt', { input: {}, preview: true, task: 'update' }))
    .entries[0]!;
  expect(preview).toMatchObject({
    outcome: 'unchanged',
    steps: [{ action: null, key: 'signed-tool:arm64' }],
  });
  note(
    'overlap, failed key retirement against cached indexes and recovery left unrelated lists and keys intact',
  );
}

test.runIf(enabled)(
  'apt verifies a signed source before reviewing its packages',
  async () => onGuests(prove),
  420_000,
);
