import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { applyPlan, runTask } from '@handspike/service/operator.js';
import type { Machine, Rig } from '@handspike/test-rig';
import { expect, test } from 'vite-plus/test';
import { z } from 'zod';

import { aptNode, fields, signedArchive, signingKeys } from './apt.rig.fixture.js';
import { guest, onGuests } from './rig.fixture.js';

const enabled = process.env.HANDSPIKE_RIG === '1';

type Node = Awaited<ReturnType<typeof aptNode>>;
const journal = z.object({
  owners: z.object({ 'node-a': z.object({ items: z.record(z.string(), z.unknown()) }) }),
});

/** The lines of a list of hashes that are about other files than these. */
const without = (lines: string[], ...paths: string[]) =>
  lines.filter((line) => !paths.some((path) => line.endsWith(` ${path}`)));

/** The guests have no other writer of these settings. */
async function configurePaths(node: Node, setting: string) {
  await node.must(`echo '${setting}' > /etc/apt/apt.conf.d/99paths`);
}

async function restorePaths(node: Node) {
  await node.must('rm /etc/apt/apt.conf.d/99paths');
}

/** Drop the verified source `tools`, whose archive is signed with `keys`, in every way that the guide names. */
async function retires(node: Node, keys: string) {
  const { apply, bundle, database, ended, last, must, native, note, plan, states, status, w } =
    node;
  const uri = 'http://127.0.0.1:8042';
  const file = '/etc/apt/sources.list.d/handspike-tools.sources';
  const record = '/var/lib/handspike-apt/tools.json';
  const source = (name: string, path: string, suite: string, architectures: string[]) => ({
    architectures,
    components: ['main'],
    keys,
    name,
    suite,
    uri: `${uri}${path}`,
  });
  const tools = source('tools', '', 'any-version', ['arm64', 'armhf']);
  const spare = source('spare', '/spare', 'stable', ['arm64', 'armhf']);
  const select = (packages: string[], ...sources: (typeof tools)[]) => {
    const nodes = { 'node-a': { account: 'builder', os: 'linux', tags: [] } };
    const groups = { base: { input: { packages, sources } } };
    writeFileSync(
      join(w.fleet, 'fleet.json'),
      JSON.stringify({ nodes, recipes: { apt: { groups } } }),
    );
  };
  /** Publish the packages in the pool of an archive of its own, beside the one of `tools`. */
  const archive = async (name: string, { archs = 'arm64 armhf', field = '', signed = true } = {}) =>
    must(`sed -e 's|/srv/repo|/srv/signed/${name}|g' -e 's/lab/stable/g' -e '/^apt-get update/d' \
  -e 's/Origin: Lab/${field}Origin: ${name}/' -e 's/arm64 armhf/${archs}/g' /usr/local/sbin/index > /srv/index-${name}
bash /srv/index-${name}; cd /srv/signed/${name}/dists/stable
${signed ? 'gpg --homedir /srv/keys --batch --yes --local-user new@example.com --clearsign --output InRelease Release' : ''}`);
  const refresh = async () => must('apt-get -qq update');
  const pin = async (name: string, pinned: string, priority: number) =>
    must(
      `printf 'Package: ${name}\nPin: ${pinned}\nPin-Priority: ${priority}\n' > /etc/apt/preferences.d/lab`,
    );
  const unpin = async () => must('rm /etc/apt/preferences.d/lab');
  const prefer = async (release: string) =>
    must(`echo 'APT::Default-Release "${release}";' > /etc/apt/apt.conf.d/99release`);
  const preferNone = async () => must('rm /etc/apt/apt.conf.d/99release');
  /** A line with the hash of each apt source, keyring, setting, package list and source record. */
  const trust = async () =>
    (
      await must(
        'find /etc/apt /usr/share/keyrings /var/lib/apt/lists /var/lib/handspike-apt -type f ! -name lock -exec sha256sum {} + | sort -k2',
      )
    ).split('\n');
  /** What the Hub has a record of for this Node. */
  const recorded = () =>
    Object.keys(
      journal.parse(JSON.parse(readFileSync(join(w.state, 'changes-apt.json'), 'utf8'))).owners[
        'node-a'
      ].items,
    ).toSorted();
  const version = async (name: string) => must(`dpkg-query -W ${fields('<Version>')} ${name}`);
  const origin = (name: string) => `${uri}/${name} stable/main arm64 Packages`;
  /** The plan stops for this one package, names the source, and nothing on the Node changes. */
  const stays = async (key: string, why = 'It needs the dropped source tools.') => {
    const before = await trust();
    const stopped = await plan();
    expect(stopped, stopped.reason).toMatchObject({
      planId: null,
      reason: expect.stringContaining(
        `No other source supplies ${key}, so the dropped source tools must stay.`,
      ),
      steps: [{ action: null, key, reason: expect.stringContaining(why) }],
    });
    expect(await trust()).toEqual(before);
    return stopped.reason!;
  };
  /** The plan is the retirement alone. */
  const leaves = async ({ packages, ...before }: Record<string, unknown>) => {
    const due = await plan();
    expect(due, due.reason).toMatchObject({
      steps: [{ action: 'retire', before, key: 'source/tools', privileged: true, proposed: null }],
    });
    expect(due.steps[0]).toHaveProperty('before.packages', packages);
    return due;
  };
  const supplied = (name: string) => ({
    lists: 'complete',
    packages: { 'signed-tool:arm64': { origins: [origin(name)], version: '1.0' } },
  });
  const added = async () =>
    expect(await apply()).toMatchObject({
      outcome: 'verified',
      steps: [{ action: 'source', outcome: 'verified' }],
    });

  // A selected package keeps its source, and the task is refused for the same reason.
  select(['signed-tool']);
  const reason = await stays('signed-tool:arm64');
  const refused = (await runTask(w.state, 'apt', { input: {}, preview: false, task: 'update' }))
    .entries[0]!;
  expect(refused).toMatchObject({ outcome: 'refused', reason });
  note(`a retained package blocks the withdrawal: ${reason}`);

  // The common configuration can look right while the program reading a view sees a different list.
  await must(`ln -s ${file} /srv/main.sources; touch /srv/ordinary.list`);
  for (const setting of [
    `Dir::Etc::sourcelist "${file}";`,
    'Dir::Etc::sourcelist "/srv/main.sources";',
    `Binary::apt-cache::Dir::Etc::sourcelist "${file}";`,
    'Binary::apt-get::Dir::Etc "/srv/other";',
    'Dir::Etc::sourceparts "/etc/apt/alias.d";',
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await configurePaths(node, setting);
    // eslint-disable-next-line no-await-in-loop
    const before = await trust();
    // eslint-disable-next-line no-await-in-loop
    const stopped = await plan();
    expect(stopped, setting).toMatchObject({
      planId: null,
      reason: expect.stringContaining('Dir::Etc::'),
      steps: [],
    });
    // eslint-disable-next-line no-await-in-loop
    expect(await trust()).toEqual(before);
  }
  for (const main of ['/srv/ordinary.list', '', '-', '/dev/null']) {
    // eslint-disable-next-line no-await-in-loop
    await configurePaths(node, `Dir::Etc::sourcelist "${main}";`);
    // eslint-disable-next-line no-await-in-loop
    await stays('signed-tool:arm64');
  }
  await restorePaths(node);
  note('a dropped source cannot replace itself through the main list or a program setting');

  // Apt reads no source alone that lacks the default release of the Node.
  await prefer('lab');
  expect(
    await must(
      `! apt-cache -o Dir::Etc::sourcelist=${file} -o Dir::Etc::sourceparts=- policy signed-tool 2>&1`,
    ),
  ).toContain("'lab' is invalid for APT::Default-Release");
  expect(await stays('signed-tool:arm64')).toBe(reason);
  await preferNone();
  note('a default release that the source lacks does not hide that the package needs it');

  // The source alone would give apt an older version, and still supplies the installed one.
  await must(
    'deb signed-tool 0.9 arm64; mv /srv/repo/pool/signed-tool_0.9_arm64.deb /srv/signed/pool/; bash /srv/index; bash /srv/sign new',
  );
  await refresh();
  await pin('signed-tool', 'version 0.9', 1001);
  expect(await must('apt-cache policy signed-tool')).toContain('Candidate: 0.9');
  await stays('signed-tool:arm64');
  await unpin();

  // An archive that apt uses only on request supplies nothing, until a pin raises it.
  await must(`mkdir -p /etc/apt/keyrings /srv/signed/{rare,open,spare}/pool
for name in rare open spare; do cp /srv/signed/pool/signed-tool_1.0_arm64.deb /srv/signed/$name/pool/; done
gpg --homedir /srv/keys --armor --export new@example.com > /etc/apt/keyrings/rare.asc
echo 'deb [arch=arm64 signed-by=/etc/apt/keyrings/rare.asc] ${uri}/rare stable main' > /etc/apt/sources.list.d/rare.list`);
  await archive('rare', { field: String.raw`NotAutomatic: yes\n` });
  await refresh();
  await stays('signed-tool:arm64');
  await prefer('stable');
  await leaves(supplied('rare'));
  await preferNone();
  await stays('signed-tool:arm64');
  note('a default release makes the NotAutomatic archive that has it supply the package');
  await pin('signed-tool', 'release o=rare', 500);
  await leaves(supplied('rare'));
  await unpin();
  await must('mv /etc/apt/sources.list.d/rare.list /srv/off/');

  // Apt names only one of two files with the same untrusted list, and the other in a warning.
  const open = (option: string) => `deb [arch=arm64 ${option}=yes] ${uri}/open stable main`;
  await archive('open', { signed: false });
  await must(
    `for name in open zz-open; do echo '${open('allow-insecure')}' > /etc/apt/sources.list.d/$name.list; done`,
  );
  await refresh();
  await stays('signed-tool:arm64');
  await must(
    `mv /etc/apt/sources.list.d/zz-open.list /srv/off/; echo '${open('trusted')}' > /etc/apt/sources.list.d/open.list`,
  );
  await refresh();
  await leaves(supplied('open'));
  // Only the dropped source is active. The default directory still contains the alternative.
  await must(`ln -s ${file} /srv/other/tools.sources`);
  await configurePaths(node, 'Dir::Etc::sourceparts "/srv/other";');
  expect(await must('apt-cache policy signed-tool')).not.toContain(origin('open'));
  expect(await plan()).toMatchObject({
    planId: null,
    reason: expect.stringContaining('sourceparts'),
    steps: [],
  });
  await restorePaths(node);
  await must('mv /etc/apt/sources.list.d/open.list /srv/off/');
  await refresh();
  note('an older pin, NotAutomatic and untrusted lists keep the source that the package needs');

  // Without its lists nothing shows what the source supplies.
  const forget = async () =>
    must('rm /var/lib/apt/lists/127.0.0.1*_any-version_main_binary-arm64_Packages*');
  await forget();
  const lacking = await stays('signed-tool:arm64', 'are missing or untrusted');
  expect(lacking).toContain('run "apt-get update" on the Node');
  await refresh();
  await stays('signed-tool:arm64');
  note(`missing lists stop the plan: ${lacking}`);

  // A replacement permits the retirement, unless apt uses it only on request.
  await archive('spare');
  select(['signed-tool'], tools, spare);
  await added();
  select(['signed-tool'], spare);
  await pin('*', 'release o=spare', 50);
  await stays('signed-tool:arm64');
  await unpin();
  await forget();
  await leaves({ lists: 'incomplete', packages: {} });
  await refresh();
  await prefer('lab');
  const unapproved = await leaves(supplied('spare'));
  expect(unapproved).toMatchObject({
    planId: null,
    reason: expect.stringContaining('not for: retire'),
  });
  await must(
    `handspike-agent approve apt --bundle ${bundle} --action source --action install --action upgrade --action uninstall --action retire --task update`,
  );
  // Only the hard link would survive retirement. Keep the spare below the usable priority.
  const copy = '/etc/apt/sources.list.d/copy.sources';
  await pin('*', 'release o=spare', 50);
  await must(`ln ${file} ${copy}`);
  const linked = await plan();
  expect(linked.steps).toMatchObject([{ action: 'retire' }]);
  expect(linked.planId).not.toBeNull();
  await must(`mv ${copy} /srv/off/; ln -s handspike-tools.sources ${copy}`);
  const unchanged = await trust();
  expect(await applyPlan(w.state, 'apt', linked.planId!)).toMatchObject({
    outcome: 'refused',
    reason: expect.stringContaining('No other source supplies signed-tool:arm64'),
  });
  expect(await trust()).toEqual(unchanged);
  await stays('signed-tool:arm64');
  // Linux accepts directory names that cannot be represented as UTF-8. Exercise both a
  // relative target under that directory and the raw bytes in a link target itself.
  const directory = String.raw`raw=$(printf '/srv/dir-\377')`;
  await must(`${directory}
mkdir "$raw"
ln -s "$raw" /srv/alias
ln -s entry "$raw/relative"
mv /srv/off/copy.sources "$raw/entry"
mv ${copy} /srv/off/short.sources
ln -s /srv/alias/relative ${copy}`);
  const throughAlias = await plan();
  expect(throughAlias.steps).toMatchObject([{ action: 'retire' }]);
  expect(throughAlias.planId).not.toBeNull();
  await must(`${directory}
mv "$raw/entry" /srv/off/hard.sources
ln -s ${file} "$raw/entry"
test ${copy} -ef ${file}`);
  expect(await applyPlan(w.state, 'apt', throughAlias.planId!)).toMatchObject({
    outcome: 'refused',
    reason: expect.stringContaining('No other source supplies signed-tool:arm64'),
  });
  expect(await trust()).toEqual(unchanged);
  await must(`${directory}
mv ${copy} /srv/off/relative.sources
ln -s "$raw/entry" ${copy}
test ${copy} -ef ${file}`);
  await stays('signed-tool:arm64');
  note(
    'a non-UTF-8 directory preserves independent supply and cannot hide a link to the dropped file',
  );
  await unpin();
  await leaves(supplied('spare'));
  await must(`mv ${copy} /srv/off/alias.sources`);
  note('a fragment pointing back to the dropped source cannot replace it at review or apply');

  // The recipe account cannot follow this unrelated link. Root sees an empty list.
  await must(`install -d -m 700 /srv/private
touch /srv/private/vendor.list
ln -s /srv/private/vendor.list /etc/apt/sources.list.d/private.list
runuser -u builder -- test ! -e /etc/apt/sources.list.d/private.list
runuser -u builder -- apt-cache policy signed-tool`);
  const reviewed = await leaves(supplied('spare'));
  expect(reviewed.planId).not.toBeNull();
  await configurePaths(node, `Dir::Etc::sourcelist "${file}";`);
  const original = await trust();
  expect(await applyPlan(w.state, 'apt', reviewed.planId!)).toMatchObject({
    outcome: 'refused',
    reason: expect.stringContaining('sourcelist'),
  });
  expect(await trust()).toEqual(original);
  await restorePaths(node);
  note('a path change after review stopped retirement without writing a mark');
  const beside = await trust();
  const packages = await database();
  expect(recorded()).toEqual(['signed-tool:arm64', 'source/spare', 'source/tools']);
  expect(await apply()).toMatchObject({
    outcome: 'verified',
    steps: [{ action: 'retire', key: 'source/tools', outcome: 'verified' }],
  });
  expect(await last()).toMatchObject({ outcome: 'verified', steps: [{ action: 'retire' }] });
  expect(without(beside, file, record)).toHaveLength(beside.length - 2);
  expect(await trust()).toEqual(without(beside, file, record));
  expect(await database()).toBe(packages);
  expect(recorded()).toEqual(['signed-tool:arm64', 'source/spare']);
  expect(await must("apt-get indextargets --format '$(SOURCESENTRY)'")).not.toContain(file);
  await must('mv /etc/apt/sources.list.d/private.list /srv/off/');
  note('an unrelated fragment inaccessible to the recipe account did not block retirement');
  const policy = await must('apt-cache policy signed-tool');
  expect(policy).toContain(origin('spare'));
  expect(policy).not.toContain('any-version');
  expect(await plan()).toMatchObject({ planId: null, steps: [{ action: null }] });
  await preferNone();
  note(
    'the approved retirement deleted the source and its record, and nothing else, under a default release that the source lacks',
  );

  // The name is free for another archive, which offers a package for every architecture in an
  // index for a foreign one.
  const foreign = source('tools', '/foreign', 'stable', ['armhf']);
  await must(
    'deb neutral 1.0 all; mkdir -p /srv/signed/foreign/pool; mv /srv/repo/pool/neutral_1.0_all.deb /srv/signed/foreign/pool/',
  );
  await archive('foreign', { archs: 'armhf' });
  select(['signed-tool', 'neutral'], spare, foreign);
  await added();
  expect(await apply()).toMatchObject({
    outcome: 'verified',
    steps: [{ action: 'install', key: 'neutral:arm64' }],
  });
  select(['signed-tool', 'neutral'], spare);
  await stays('neutral:arm64');
  note('a retired source is declared again, and supplies a package for all from a foreign index');

  // While the package of the source goes, a newer version of another one waits.
  await must(
    'deb signed-tool 2.0 arm64; mv /srv/repo/pool/signed-tool_2.0_arm64.deb /srv/signed/spare/pool/',
  );
  await archive('spare');
  await refresh();
  select(['signed-tool', 'neutral'], spare, foreign);
  expect((await plan()).steps).toMatchObject([
    { action: null, key: 'neutral:arm64' },
    { action: 'upgrade', key: 'signed-tool:arm64' },
  ]);
  select(['signed-tool'], spare);
  expect((await plan()).steps).toMatchObject([
    {
      action: null,
      key: 'signed-tool:arm64',
      reason: expect.stringContaining('waits for the retirement of the source tools'),
    },
    { action: 'uninstall', key: 'neutral:arm64', privileged: true },
  ]);
  await native();
  const kept = await trust();
  expect(await apply()).toMatchObject({
    outcome: 'verified',
    steps: [{ action: 'uninstall', key: 'neutral:arm64', outcome: 'verified' }],
  });
  expect(await native()).toEqual({ log: ['remove neutral:all 1.0 <none>'], unfinished: [] });
  expect(await trust()).toEqual(kept);
  expect(await version('signed-tool')).toBe('1.0');
  await leaves({ lists: 'complete', packages: {} });
  expect((await apply()).outcome).toBe('verified');
  expect(await trust()).toEqual(without(kept, file, record));
  expect((await plan()).steps).toMatchObject([{ action: 'upgrade', key: 'signed-tool:arm64' }]);
  note('a dropped package is uninstalled first, and a newer version waits for the retirement');

  // A package that is handed back stays, and no longer keeps the source.
  select(['signed-tool', 'neutral'], spare, foreign);
  await added();
  expect((await apply()).steps).toMatchObject([
    { action: 'install', key: 'neutral:arm64', outcome: 'verified' },
    { action: 'upgrade', key: 'signed-tool:arm64', outcome: 'verified' },
  ]);
  select(['signed-tool'], spare);
  const settled = await trust();
  const owned = await database();
  expect(await apply(true)).toMatchObject({
    outcome: 'verified',
    steps: [{ action: 'hand-back', key: 'neutral:arm64', outcome: 'verified' }],
  });
  expect(await trust()).toEqual(settled);
  expect(recorded()).toEqual(['signed-tool:arm64', 'source/spare', 'source/tools']);
  await leaves({ lists: 'complete', packages: {}, pending: null });
  note('a package that was handed back stays installed, and its source can go');

  // The source file cannot be deleted, so the retirement stops after its mark.
  await must(`chattr +i ${file}`);
  expect(await apply()).toMatchObject({
    outcome: 'uncertain',
    steps: [{ action: 'retire', outcome: 'uncertain' }],
  });
  await must(`chattr -i ${file}`);
  expect(without(await trust(), record)).toEqual(without(settled, record));
  expect(await must(`cat ${record}`)).toContain('"retiring"');
  const halfway = await leaves({
    active: { uri: foreign.uri },
    lists: 'complete',
    packages: {},
    pending: expect.any(String),
  });

  // A frozen file system holds the deletion. Its process is killed there, and the file goes at the
  // thaw, so nobody is left to delete the record.
  const mark = async () => must(`sha256sum ${record}`);
  const marked = await mark();
  await must(`truncate -s 16M /srv/parts.img; mkfs.ext4 -q /srv/parts.img; mount -o loop /srv/parts.img /mnt
rmdir /mnt/lost+found; cp -a /etc/apt/sources.list.d/. /mnt/; umount /mnt
mount -o loop /srv/parts.img /etc/apt/sources.list.d; fsfreeze -f /etc/apt/sources.list.d`);
  const held = applyPlan(w.state, 'apt', halfway.planId!);
  await expect.poll(mark, { timeout: 20_000 }).not.toBe(marked);
  await must(`test -e ${file}; systemctl stop handspike-agent
systemctl kill --kill-whom=all --signal=KILL 'handspike-privileged@*'; fsfreeze -u /etc/apt/sources.list.d`);
  expect((await held).outcome).toBe('owed');
  await status('disconnected');
  await must('systemctl start handspike-agent');
  expect(await ended()).toMatchObject({
    needsReview: true,
    outcome: 'uncertain',
    steps: [{ action: 'retire', key: 'source/tools', outcome: 'uncertain' }],
  });
  expect(without(await trust(), record)).toEqual(without(settled, file, record));
  expect(await must(`cat ${record}`)).toContain('"retiring"');
  expect(await database()).toBe(owned);
  expect(recorded()).toContain('source/tools');
  await must(`ln -s ${file}/// /srv/dangling.sources`);
  await configurePaths(node, 'Dir::Etc::sourcelist "/srv/dangling.sources";');
  expect(await plan()).toMatchObject({
    planId: null,
    reason: expect.stringContaining('dropped source tools'),
  });
  await restorePaths(node);
  note('a dangling main list with trailing slashes still blocks recovery');
  await leaves({ active: null, lists: 'none', packages: {}, pending: expect.any(String) });
  expect(await apply()).toMatchObject({
    outcome: 'verified',
    steps: [{ action: 'retire', outcome: 'verified' }],
  });
  expect(await trust()).toEqual(without(settled, file, record));
  expect(await database()).toBe(owned);
  expect(await states('neutral', 'signed-tool')).toEqual([
    'neutral installed',
    'signed-tool installed',
  ]);
  expect(recorded()).toEqual(['signed-tool:arm64', 'source/spare']);
  expect(await plan()).toMatchObject({ planId: null, steps: [{ action: null }] });
  // Each check of a dropped source removes its private folder of links.
  expect(await must('ls -d /tmp/handspike-sources-* 2>/dev/null || true')).toBe('');
  note('an interrupted retirement shows what it left, and a new review finishes it');
}

async function prove(rig: Rig, machine: Machine, binary: Uint8Array) {
  await guest(rig, machine).must(signingKeys);
  const node = await aptNode(rig, machine, binary);
  const { must, w, apply, plan, bundle, status, ended, note, states } = node;
  await must(signedArchive);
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
  await must('mkdir /srv/other; ln -s /etc/apt/sources.list.d /etc/apt/alias.d');
  await configurePaths(node, 'Dir::Etc::sourceparts "/srv/other";');
  expect(await plan()).toMatchObject({
    planId: null,
    reason: expect.stringContaining('sourceparts'),
    steps: [],
  });
  await must(`test ! -e ${file} && test ! -d /var/lib/handspike-apt`);
  await restorePaths(node);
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
  await configurePaths(node, 'Dir::Etc::sourceparts "/srv/other";');
  const stopped = (await runTask(w.state, 'apt', { input: {}, preview: false, task: 'update' }))
    .entries[0]!;
  expect(stopped).toMatchObject({
    outcome: 'refused',
    reason: expect.stringContaining('sourceparts'),
  });
  await restorePaths(node);
  await retires(node, next);
}

test.runIf(enabled)(
  'apt verifies a signed source before reviewing its packages, and retires it when nothing needs it',
  async () => onGuests(prove),
  420_000,
);
