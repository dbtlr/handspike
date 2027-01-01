// Scheduled upgrades of the apt recipe on two real machines with one Hub, whose clock the test moves.
// One Node is named in the schedule and the other is only a target, and then they change places.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Run } from '@handspike/api/tasks.js';
import { startHub } from '@handspike/hub/src/hub.js';
import {
  applyPlan,
  planChanges,
  readHistory,
  readStatus,
  request,
  runTask,
} from '@handspike/service/operator.js';
import type { Machine, Rig } from '@handspike/test-rig';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { processHandle } from '@loomcli/core';
import { expect, onTestFinished, test } from 'vite-plus/test';
import { z } from 'zod';

import {
  aptBundle,
  copyRecipes,
  nativeLog,
  packageTools,
  signedArchive,
  signingKeys,
} from './apt.rig.fixture.js';
import { workspace } from './loopback.fixture.js';
import { guest, withGuests } from './rig.fixture.js';

// Starts real virtual machines, so it runs only when asked, on an idle rig: HANDSPIKE_RIG=1.
const enabled = process.env.HANDSPIKE_RIG === '1';
const day = 24 * 60 * 60 * 1000;
const names = ['node-a', 'node-b'] as const;
type Name = (typeof names)[number];
const packages = ['need', 'ord', 'oth', 'sec', 'sib', 'signed-tool', 'upd'];
const unnamed = 'does not name this Node';

// `pocket security|updates name version` publishes a package as the distribution itself would, so
// that the automatic updates of the system treat it by their own, unchanged settings.
const pockets = String.raw`
cat > /usr/local/sbin/pocket <<'X'
#!/bin/bash
set -e; . /etc/os-release; suite=$VERSION_CODENAME-$1; root=/srv/$1; mkdir -p $root/pool
if [ $ID = debian ]; then origin=Debian; label=Debian; [ $1 = security ] && label=Debian-Security; else origin=Ubuntu; label=Ubuntu; fi
deb $2 $3 arm64; mv /srv/repo/pool/$2_$3_arm64.deb $root/pool/
echo "deb [trusted=yes] file:$root $suite main" > /etc/apt/sources.list.d/$1.list
sed -e "s|/srv/repo|$root|g" -e "s/Origin: Lab/Origin: $origin/" -e "s/Label: Lab/Label: $label/" -e "s/lab/$suite/g" /usr/local/sbin/index | bash
X
chmod 755 /usr/local/sbin/pocket`;

const outcomes = (run: Run) =>
  Object.fromEntries(
    run.steps.map((step) => [step.key.replace(':arm64', ''), step.held ? 'held' : step.outcome]),
  );
const stepOf = (run: Run, name: string) => run.steps.find((s) => s.key === `${name}:arm64`)!;
const due = (run: Run) => (run.trigger.kind === 'schedule' ? run.trigger.due : undefined);
const journal = z.object({
  owners: z.record(z.string(), z.object({ items: z.record(z.string(), z.unknown()) })),
});

/** One Hub with both machines as Nodes that the same recipe targets. */
async function fleetOf(rig: Rig, binary: Uint8Array) {
  const w = workspace();
  copyRecipes(w.fleet);
  const clock = { everyMs: day, now: () => clock.time, time: Date.parse('2027-01-10T12:00:00Z') };
  let listen = '127.0.0.1:0';
  const start = async () => startHub(w.state, listen, runOpenssl, () => {}, w, clock);
  const keys: Record<Name, string> = { 'node-a': '', 'node-b': '' };
  /** Give both Nodes the same packages, and the schedule this list, no list, or no schedule. */
  const declare = (on?: Name[] | 'all', key: Partial<Record<Name, string>> = {}) => {
    const sourceOf = (name: Name) => ({
      architectures: ['arm64'],
      components: ['main'],
      keys: key[name] ?? keys[name],
      name: 'tools',
      suite: 'any-version',
      uri: 'http://127.0.0.1:8042',
    });
    const own = names.map((name) => [
      `of-${name}`,
      { input: { packages: [], sources: [sourceOf(name)] }, on: { nodes: [name] } },
    ]);
    const groups = { base: { input: { packages } }, ...Object.fromEntries(own) };
    const named = Array.isArray(on) ? { on: { nodes: on } } : {};
    const nightly = { daily: '03:00', run: { task: 'update' }, ...named };
    const account = { account: 'builder', os: 'linux', tags: [] };
    writeFileSync(
      join(w.fleet, 'fleet.json'),
      JSON.stringify({
        nodes: { 'node-a': account, 'node-b': account },
        recipes: { apt: { groups, schedules: on ? { nightly } : {} } },
        timeZone: 'UTC',
      }),
    );
  };
  declare();
  let hub = await start();
  listen = new URL(hub.origin).host;
  onTestFinished(async () => hub.stop());
  const status = async (name: Name, wanted: string) =>
    expect
      .poll(async () => (await readStatus(w.state)).find((row) => row.node === name)?.status, {
        timeout: 40_000,
      })
      .toBe(wanted);
  const all = async () => (await readHistory(w.state, 'apt')).entries;
  const runs = async (name: Name) =>
    (await all()).filter((e): e is Run => e.kind === 'run' && e.node === name);
  const today = () => `${new Date(clock.time).toISOString().slice(0, 10)}T03:00:00.000Z`;
  /** The run of the latest due time on a Node, once it has ended. */
  const ended = async (name: Name) => {
    const find = async () => (await runs(name)).find((run) => due(run) === today());
    await expect
      .poll(async () => (await find())?.outcome ?? 'owed', { timeout: 60_000 })
      .not.toBe('owed');
    return (await find())!;
  };

  const bundle = await aptBundle(w.fleet);
  const setUp = async (name: Name, machine: Machine) => {
    const { install, must } = guest(rig, machine);
    await request(w.state, name);
    await must(`${signingKeys}\n${packageTools}\n${signedArchive}\n${pockets}`);
    const flags = '--allow-apply --allow-scheduled';
    const pair = join(w.state, `pairings/${name}.json`);
    await install({ flags, hub: hub.origin, pair }, binary);
    await must(String.raw`for p in need ord sec upd; do deb $p 1.0 arm64; done
deb libsib 1.0 arm64 'Source: sibsrc\n'; deb sib 1.0 arm64 'Source: sibsrc\nDepends: libsib (= 1.0)\n'
deb libother 1.0 arm64; deb oth 1.0 arm64 'Depends: libother\n'; index
/usr/local/bin/handspike-agent approve apt --bundle ${bundle} --action source --action adopt --action install --action upgrade --task update`);
    keys[name] = await must('gpg --homedir /srv/keys --armor --export old@example.com');
    const native = nativeLog(must);
    const plan = async () => (await planChanges(w.state, 'apt', name, false)).entries[0]!;
    return {
      /** Review what differs from the declaration, and apply it. */
      apply: async () => {
        const { planId, reason } = await plan();
        expect(planId, reason).not.toBeNull();
        const applied = await applyPlan(w.state, 'apt', planId!);
        expect(applied.outcome, JSON.stringify(applied)).toBe('verified');
        return applied.steps.filter((step) => step.action !== null);
      },
      kind: machine.kind,
      /** The keys of everything that is managed on the Node. */
      managed: () =>
        Object.keys(
          journal.parse(JSON.parse(readFileSync(join(w.state, 'changes-apt.json'), 'utf8'))).owners[
            name
          ]!.items,
        ).toSorted(),
      must,
      name,
      native,
      reconnect: async () => {
        await must('systemctl start handspike-agent');
        await status(name, 'connected');
      },
      stop: async () => {
        await must('systemctl stop handspike-agent');
        await status(name, 'disconnected');
      },
      /** Hashes of every source, key and source record. */
      trust: async () =>
        must(
          'find /etc/apt/sources.list.d /etc/apt/keyrings /usr/share/keyrings /var/lib/handspike-apt -type f -exec sha256sum {} + 2>/dev/null | sort -k2',
        ),
      update: async () =>
        (await runTask(w.state, 'apt', { input: {}, node: name, preview: false, task: 'update' }))
          .entries[0]!,
    };
  };
  const [first, second] = await Promise.all(
    names.map(async (name, index) => setUp(name, rig.machines[index]!)),
  );
  return {
    all,
    /** Move the clock to the next due time, or past several, and let the Hub look. */
    arrive: async (days = 1) => {
      clock.time = Date.parse(today()) + days * day + 1000;
      await hub.checkSchedules();
    },
    check: async () => hub.checkSchedules(),
    clock,
    declare,
    ended,
    nodes: [first!, second!] as const,
    restartHub: async (whileStopped: () => void = () => {}) => {
      await hub.stop();
      whileStopped();
      hub = await start();
      await hub.checkSchedules();
    },
    runs,
    status,
    sweep: async () => hub.checkOwed(),
    today,
  };
}
type Fleet = Awaited<ReturnType<typeof fleetOf>>;
type Node = Fleet['nodes'][number];

/** Everything once, with `node` named in the schedule and `other` only a target. */
async function prove(fleet: Fleet, node: Node, other: Node, base: number) {
  const { arrive, check, declare, ended, restartHub, runs, status, sweep } = fleet;
  const v = (step: number) => `${base + step}.0`;
  const note = (text: string) =>
    processHandle().stderr.write(`${node.kind} named, ${other.kind} not: ${text}\n`);
  const release = async (version: string, more = '') =>
    Promise.all([node, other].map(async (n) => n.must(`deb ord ${version} arm64; ${more}\nindex`)));
  declare([node.name]);
  await check();
  await Promise.all([node.native(), other.native()]);

  // One upgrade of each kind, from the distribution-like archive and from a managed repository.
  await release(
    v(1),
    String.raw`deb libsib ${v(1)} arm64 'Source: sibsrc\n'; deb sib ${v(1)} arm64 'Source: sibsrc\nDepends: libsib (= ${v(1)})\n'
deb need-lib-${base} 1.0 arm64; deb need ${v(1)} arm64 'Depends: need-lib-${base}\n'
deb libother ${v(1)} arm64; deb oth ${v(1)} arm64 'Depends: libother (>= ${v(1)})\n'; deb bystander ${v(1)} arm64
deb signed-tool ${v(1)} arm64; mv /srv/repo/pool/signed-tool_${v(1)}_arm64.deb /srv/signed/pool/; bash /srv/index; bash /srv/sign old`,
  );
  const before = { managed: node.managed(), trust: await node.trust() };
  const requestedBefore = (await runs(other.name)).length;
  await arrive();
  const scheduled = await ended(node.name);
  const expected = {
    need: 'held',
    ord: 'verified',
    oth: 'held',
    sib: 'verified',
    'signed-tool': 'verified',
  };
  expect(scheduled, JSON.stringify(scheduled)).toMatchObject({
    outcome: 'verified',
    trigger: { kind: 'schedule', name: 'nightly' },
  });
  expect(outcomes(scheduled)).toEqual(expected);
  expect(stepOf(scheduled, 'need').reason).toContain(`needs new packages: need-lib-${base}:arm64`);
  expect(stepOf(scheduled, 'oth').reason).toContain('libother:arm64, which is not managed');
  const moved = (await node.native()).log;
  expect(moved.map((line) => line.replace(/ \S+ (\S+)$/u, ' $1'))).toEqual(
    ['libsib', 'ord', 'sib', 'signed-tool'].map((name) => `upgrade ${name}:arm64 ${v(1)}`),
  );
  expect(await node.trust()).toBe(before.trust);
  expect(node.managed()).toEqual(before.managed);
  // The other Node is a target of the same recipe with the same permissions, and got nothing.
  expect(await runs(other.name)).toHaveLength(requestedBefore);
  expect(await other.native()).toEqual({ log: [], unfinished: [] });
  const requested = await other.update();
  expect(requested).toMatchObject({ outcome: 'verified', trigger: { kind: 'operator' } });
  expect(outcomes(requested)).toEqual(expected);
  expect((await other.native()).log).toHaveLength(4);
  note('the schedule upgraded the named Node alone, with the holds of a request on the other');

  // A review completes what was held. The library of `oth` is not selected, so that one has to go.
  await node.must(`rm /srv/repo/pool/{oth,libother}_??.0_arm64.deb; index`);
  expect((await node.apply()).map(({ action, key }) => `${action} ${key}`)).toEqual([
    'upgrade need:arm64',
    `install need-lib-${base}:arm64`,
  ]);
  await node.native();
  await arrive();
  expect(await ended(node.name)).toMatchObject({ outcome: 'unchanged', steps: [] });
  expect(await node.native()).toEqual({ log: [], unfinished: [] });
  note('a review completed the held upgrade, and the next time found nothing to do');

  // The Hub is stopped for three due times.
  await release(v(2));
  const missed = async () =>
    (await fleet.all()).flatMap((e) => (e.kind === 'schedule' ? [`${e.outcome} ${e.count}`] : []));
  const missedBefore = (await missed()).length;
  await restartHub(() => {
    fleet.clock.time = Date.parse(fleet.today()) + 3 * day + 1000;
  });
  expect(await ended(node.name)).toMatchObject({
    outcome: 'verified',
    steps: [{ after: { version: v(2) }, key: 'ord:arm64' }],
  });
  expect((await missed()).slice(missedBefore)).toEqual(['missed 2']);
  expect((await node.native()).log).toEqual([`upgrade ord:arm64 ${v(1)} ${v(2)}`]);
  await status(other.name, 'connected');
  note('three times that the Hub missed gave one run');

  // The Node is away at a due time, and the Hub restarts before the Node returns.
  await node.stop();
  await arrive();
  await release(v(3));
  await restartHub();
  expect((await runs(node.name)).at(-1)).toMatchObject({ outcome: 'owed' });
  await node.reconnect();
  expect(await ended(node.name)).toMatchObject({ outcome: 'verified' });
  expect((await node.native()).log).toEqual([`upgrade ord:arm64 ${v(2)} ${v(3)}`]);
  await sweep();
  await status(other.name, 'connected');
  expect((await node.native()).log).toEqual([]);
  note('an owed run survived a restart of the Hub and ran once');

  // The Agent and the Hub both restart while a package script runs.
  const slow = String.raw`rm -f /srv/out/slow /srv/out/go
printf '#!/bin/sh\n[ "$1" = configure ] || exit 0\ntouch /srv/out/slow\nwhile [ ! -e /srv/out/go ]; do sleep 0.1; done\n' > /srv/post/ord`;
  const running = async () =>
    expect
      .poll(async () => node.must('ls /srv/out/slow 2>/dev/null || true'), { timeout: 30_000 })
      .toBe('/srv/out/slow');
  await node.must(`${slow}\ndeb ord ${v(4)} arm64; rm /srv/post/ord; index`);
  await arrive();
  await running();
  await node.must('systemctl restart handspike-agent');
  await restartHub();
  await status(node.name, 'connected');
  await node.must('touch /srv/out/go');
  expect(await ended(node.name)).toMatchObject({
    outcome: 'verified',
    steps: [{ after: { upgradeCommandRan: true, version: v(4) }, key: 'ord:arm64' }],
  });
  expect((await node.native()).log).toEqual([`upgrade ord:arm64 ${v(3)} ${v(4)}`]);
  note('an upgrade that outlived the Agent and the Hub ran once');

  // The list drops the Node while it is away, and names it again before it returns.
  await node.stop();
  await release(v(5));
  await arrive();
  await expect.poll(async () => (await runs(node.name)).at(-1)?.outcome).toBe('owed');
  declare([other.name]);
  await check();
  expect(await ended(node.name)).toMatchObject({
    outcome: 'skipped',
    reason: expect.stringContaining(unnamed),
    steps: [],
  });
  declare([node.name]);
  await check();
  await node.reconnect();
  await sweep();
  const count = (await runs(node.name)).length;
  expect(await node.native()).toEqual({ log: [], unfinished: [] });
  await arrive();
  expect(await ended(node.name)).toMatchObject({ outcome: 'verified' });
  expect(await runs(node.name)).toHaveLength(count + 1);
  expect((await node.native()).log).toEqual([`upgrade ord:arm64 ${v(4)} ${v(5)}`]);
  note('a withdrawn run stayed withdrawn, and the next due time ran');

  // Without its list the schedule has no authority: for the actions that are left, and at the start.
  await node.must(String.raw`${slow}
deb ord ${v(6)} arm64; rm /srv/post/ord
deb libsib ${v(6)} arm64 'Source: sibsrc\n'; deb sib ${v(6)} arm64 'Source: sibsrc\nDepends: libsib (= ${v(6)})\n'; index`);
  await arrive();
  await running();
  declare('all');
  await node.must('touch /srv/out/go');
  const midway = await ended(node.name);
  expect(midway.outcome, JSON.stringify(midway)).toBe('partial');
  expect(outcomes(midway)).toEqual({ ord: 'verified', sib: 'failed' });
  expect(stepOf(midway, 'sib').reasonForOutcome).toContain(unnamed);
  expect((await node.native()).log).toEqual([`upgrade ord:arm64 ${v(5)} ${v(6)}`]);
  await other.native();
  await arrive();
  for (const n of [node, other]) {
    // eslint-disable-next-line no-await-in-loop
    expect(await ended(n.name), n.kind).toMatchObject({
      outcome: 'refused',
      reason: expect.stringContaining(unnamed),
    });
    // eslint-disable-next-line no-await-in-loop
    expect(await n.native(), n.kind).toEqual({ log: [], unfinished: [] });
  }
  note('root refused the rest of a run whose schedule lost its list, and both Nodes the next one');

  // A new key waits for its review, and no schedule installs it.
  const rotated = await node.must('gpg --homedir /srv/keys --armor --export');
  declare([node.name], { [node.name]: rotated });
  const trusted = await node.trust();
  await arrive();
  expect(await ended(node.name)).toMatchObject({
    outcome: 'refused',
    reason: expect.stringContaining('Review and refresh the apt source'),
  });
  expect(await node.trust()).toBe(trusted);
  expect(await node.native()).toEqual({ log: [], unfinished: [] });
  declare([node.name]);
  await arrive();
  expect(outcomes(await ended(node.name))).toEqual({ sib: 'verified' });
  await node.native();
  note('a declared key rotation stopped the schedule and changed no trust');

  // The automatic updates of the system, with the settings that the distribution ships.
  await node.must(`pocket security sec ${v(7)}; pocket updates upd ${v(7)}; unattended-upgrade`);
  const automatic = (await node.native()).log;
  expect(automatic.map((line) => line.split(' ')[1])).toEqual(['sec:arm64']);
  await arrive();
  const beside = await ended(node.name);
  expect(outcomes(beside), JSON.stringify(beside)).toEqual({ upd: 'verified' });
  expect((await node.native()).log.map((line) => line.split(' ')[1])).toEqual(['upd:arm64']);
  note('the system took its security update alone, and the schedule the rest without claiming it');

  // Fleet keeps the system-wide upgrade, which takes what no schedule may touch.
  await node.must('apt-get -y -q upgrade');
  const wide = (await node.native()).log;
  expect(wide.map((line) => line.split(' ')[1])).toEqual(['bystander:arm64']);
  await arrive();
  expect(await ended(node.name)).toMatchObject({ outcome: 'unchanged', steps: [] });
  expect(node.managed()).toEqual(before.managed);
  note('a system-wide upgrade took the package that is not managed');
}

test.runIf(enabled)(
  'a schedule upgrades only the Node that it names, on Debian and Ubuntu in both roles',
  async () =>
    withGuests(async (rig, binary) => {
      const fleet = await fleetOf(rig, binary);
      const [first, second] = fleet.nodes;
      fleet.declare();
      await Promise.all(
        fleet.nodes.map(async (node) => {
          await fleet.status(node.name, 'connected');
        }),
      );
      for (const node of fleet.nodes) {
        // The Hub takes one plan or apply at a time.
        // eslint-disable-next-line no-await-in-loop
        expect(await node.apply()).toMatchObject([{ action: 'source' }]);
        // eslint-disable-next-line no-await-in-loop
        expect(await node.apply()).not.toEqual([]);
      }
      await prove(fleet, first, second, 10);
      await prove(fleet, second, first, 20);
    }),
  900_000,
);
