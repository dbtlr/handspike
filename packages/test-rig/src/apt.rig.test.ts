import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { describePlan } from '@handspike/api/describe.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import {
  planAnswerSchema,
  planViewSchema,
  runRecordSchema,
  stateAnswerSchema,
} from '@handspike/api/requests.js';
import type { PlanView, StateAnswer } from '@handspike/api/requests.js';
import { scratchRoot } from '@handspike/testing/scratch.js';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vite-plus/test';
import { z } from 'zod';

import { status as rigStatus } from './index.js';
import type { Machine, Rig } from './index.js';
import {
  compile,
  gatewayOf,
  guestOf,
  hubMain,
  hubServing,
  relayTo,
  runOnMac,
  shellWord,
} from './shipped.js';
import type { CommandResult, Guest, GuestProgram, OnEnd } from './shipped.js';

// The apt package adapter (docs/packages.md, "apt items") on the rig's Debian guest, with the
// shipped programs, as mise.rig.test.ts runs them: the Hub's `serve` and its own commands on the
// Mac from the checkout, over a scratch database and a scratch Fleet configuration checkout,
// reached by the guest through the relay on the Mac; the Agent and the CLI, compiled for the guest,
// run there as the rig's account in one folder of its home. The Node is paired by approval, so the
// Hub holds no SSH route to it, and every change reaches the guest over the Agent connection.
//
// apt is the system's, so one Node is enough, and the test changes the guest's packages: it
// records what dpkg lists before it starts, and puts back what it changed at the end. Every apt
// change runs online, because a run refreshes the index before its first install or upgrade.
//
// The tests run in order, each from where the one before left it.

const runs = process.env.HANDSPIKE_RIG === '1';
const minute = 60 * 1000;
vi.setConfig({ hookTimeout: 15 * minute, testTimeout: 10 * minute });

/** The Agent's check-in interval, in seconds, so a change reaches the Hub's plan within one. */
const checkInSeconds = 20;
const settleMs = 4 * minute;
/** The folder on the guest, under the account's home. */
const guestFolder = 'handspike-apt';
/** The sudo rule `apt.elevation: user` relies on, in a file the test owns. */
const sudoersFile = '/etc/sudoers.d/handspike-apt-rig';
const sudoersRule = 'user ALL=(root) NOPASSWD:SETENV: /usr/bin/apt-get';
/** A rule an earlier experiment may have left; removed so the default elevation is honest. */
const strayRule = '/etc/sudoers.d/90-apt';
const authorizedNext = 'handspike apply --sudo-stdin --yes';
/** The CLI's exit for a run that needs sudo, and for one whose every operation is held. */
const needsSudoExit = 80;
const heldExit = 75;

const node = nodeIdentitySchema.parse('node-a');

// A private, guest-only repository makes the preferred candidate reproducible even on
// an image with no index. No package has files, dependencies or installation scripts.
const upgraded = 'handspike-rig-example';
const older = '18.1';
const candidate = '18.2';
const buildRepository = `set -e
mkdir /var/local/handspike-apt-rig
cd /var/local/handspike-apt-rig
mkdir -p pkg/DEBIAN
for version in 18.1 18.2 18.3 19; do
  cat > pkg/DEBIAN/control <<END
Package: ${upgraded}
Version: $version
Architecture: all
Maintainer: Example <test@example.com>
Description: empty package for the disposable rig
END
  dpkg-deb --build pkg "$version.deb"
  {
    cat pkg/DEBIAN/control
    echo "Filename: ./$version.deb"
    echo "Size: $(stat -c %s "$version.deb")"
    echo "SHA256: $(sha256sum "$version.deb" | cut -d' ' -f1)"
    echo
  } > "$version.index"
done
cat 18.1.index 18.2.index > Packages
echo 'deb [trusted=yes] file:/var/local/handspike-apt-rig ./' > /etc/apt/sources.list.d/handspike-apt-rig.list`;

const itemOf = (name: string) => `packages.item:apt:${name}`;
const holdOf = (name: string) => `packages:apt:hold:${name}`;

const applyResultSchema = z.looseObject({
  next: z.string().optional(),
  outcome: z.string(),
  plan: planViewSchema.optional(),
  reason: z.string().optional(),
  record: runRecordSchema.optional(),
});
const listedSchema = z.array(z.looseObject({ node: z.string(), state: z.string() }));

/** Polls `read` until `holds`, failing after `timeoutMs` with the last value read. */
async function until<T>(
  what: string,
  read: () => Promise<T> | T,
  holds: (value: T) => boolean,
  timeoutMs = settleMs,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- polling until the deadline.
    const value = await read();
    if (holds(value)) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting until ${what}; last seen: ${JSON.stringify(value)}`);
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- polling until the deadline.
    await Bun.sleep(1000);
  }
}

/** Reads stdout as JSON with `schema`, failing with everything the command printed. */
function parsed<T>(schema: z.ZodType<T>, ran: CommandResult): T {
  try {
    return schema.parse(JSON.parse(ran.stdout));
  } catch (error) {
    throw new Error(
      `Could not read the output (exit ${String(ran.code)}): ${String(error)}\nstdout: ${ran.stdout}\nstderr: ${ran.stderr}`,
      { cause: error },
    );
  }
}

/** Writes `contents` at `path` in the Fleet configuration checkout. */
function writeIn(checkout: string, path: string, contents: string) {
  mkdirSync(dirname(join(checkout, path)), { recursive: true });
  writeFileSync(join(checkout, path), contents);
}

const hostFile = [
  `name: ${node}`,
  'os: debian',
  `checkInInterval: ${String(checkInSeconds)}`,
  'grants: [apply]',
  '',
].join('\n');

/** An apt item as `packages.yaml` declares it, in YAML's flow form. */
type Declared = { name: string; version?: string; state?: 'absent' };
const packagesFile = (items: readonly Declared[], elevation?: 'user' | 'sudo') =>
  `items:\n${items
    .map(
      ({ name, state, version }) =>
        `  - {manager: apt, name: ${name}${version === undefined ? '' : `, version: ${JSON.stringify(version)}`}${state === undefined ? '' : `, state: ${state}`}}\n`,
    )
    .join('')}${elevation === undefined ? '' : `apt:\n  elevation: ${elevation}\n`}`;

const operationsOf = (plan: PlanView | undefined) =>
  plan?.run.map(({ operation }) => operation.id) ?? [];
const settled = (plan: PlanView | undefined) =>
  plan !== undefined && plan.run.length === 0 && plan.held.length === 0;
const heldOf = (plan: PlanView, name: string) => plan.held.find(({ id }) => id === itemOf(name));

const aptRows = (state: StateAnswer) => state.packages?.apt?.rows ?? [];
const rowOf = (state: StateAnswer, name: string) => aptRows(state).find((row) => row.name === name);

/** dpkg's record of one package: its status, as `${db:Status-Status}` gives it, and version. */
type Listed = { status: string; version: string };

/** Prints a key line of the proof, for the report of a run. */
const say = (line: string) => {
  console.info(`[apt linux] ${line}`);
};

describe.runIf(runs)('the apt adapter on the linux guest', () => {
  let rig: Rig;
  let machine: Machine;
  let scratch = '';
  let database = '';
  let checkout = '';
  let guest: Guest | undefined;
  let relay: Awaited<ReturnType<typeof relayTo>>;
  let agent: GuestProgram | undefined;
  const ends: (() => Promise<void> | void)[] = [];
  const onEnd: OnEnd = (stop) => {
    ends.push(stop);
  };
  /** What dpkg listed before the test changed anything, by `name:arch`. */
  let before: Map<string, Listed> | undefined;
  let repository = false;
  /** The refresh time `handspike state` reported after the authorized apply refreshed the index. */
  let refreshedAt: string | undefined;

  const guestOrFail = (): Guest => {
    if (guest === undefined) {
      throw new Error('The guest is not set up.');
    }
    return guest;
  };
  const hubCommand = (argv: readonly string[]) =>
    runOnMac(['bun', hubMain, ...argv, '--database', database]);
  const declare = (items: readonly Declared[], elevation?: 'user' | 'sudo') => {
    writeIn(checkout, `layers/host-${node}/packages.yaml`, packagesFile(items, elevation));
  };
  const password = async () => (await Bun.file(machine.passwordFile).text()).trim();

  /** Runs `script` as root on the guest, with the account's password on sudo's input. */
  const asRoot = async (script: string) =>
    guestOrFail().run(
      `sudo -S -p "" /bin/sh -c ${shellWord(script)}`,
      new Blob([`${await password()}\n`]),
      false,
    );

  /** What dpkg lists of every package it knows, by `name:arch`. */
  const dpkgList = async (): Promise<Map<string, Listed>> => {
    const ran = await guestOrFail().run(
      `dpkg-query -W -f '\${Package}:\${Architecture}\\t\${db:Status-Status}\\t\${Version}\\n'`,
    );
    expect(ran.code, ran.stderr).toBe(0);
    return new Map(
      ran.stdout
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => {
          const [name = '', status = '', version = ''] = line.split('\t');
          return [name, { status, version }] as const;
        }),
    );
  };
  /** dpkg's status abbreviation and version of `name`, such as `ii 2.10-5`, or `unknown`. */
  const dpkg = async (name: string): Promise<string> => {
    const ran = await guestOrFail().run(
      `dpkg-query -W -f '\${db:Status-Abbrev}\${Version}' ${shellWord(name)} 2>/dev/null`,
    );
    return ran.code === 0 ? ran.stdout.trim() : 'unknown';
  };
  /** The time of the last refresh of apt's index, read as the adapter reads it. */
  const indexTime = async (): Promise<number> => {
    const ran = await guestOrFail().run(
      'stat -c %Y /var/lib/apt/lists/partial /var/lib/apt/lists/*_Packages* /var/lib/apt/lists/*Release 2>/dev/null | sort -n | tail -n 1',
    );
    expect(ran.code, ran.stderr).toBe(0);
    return Number(ran.stdout.trim());
  };

  const listedState = async () =>
    parsed(listedSchema, await hubCommand(['node', 'list', '--fleet', checkout]));
  /** The Hub's plan for the Node, as authorized when `sudo`, or undefined while it makes none. */
  const plan = async (sudo = false): Promise<PlanView | undefined> => {
    const ran = await hubCommand([
      'node',
      'plan',
      node,
      '--fleet',
      checkout,
      ...(sudo ? ['--sudo'] : []),
    ]);
    const answer = parsed(planAnswerSchema, ran);
    return answer.outcome === 'planned' ? answer.plan : undefined;
  };
  const untilPlan = async (
    what: string,
    holds: (plan: PlanView) => boolean,
    sudo = false,
  ): Promise<PlanView> =>
    (await until(
      `${node}'s plan ${what}`,
      () => plan(sudo),
      (seen) => seen !== undefined && holds(seen),
    )) as PlanView;
  /** Waits until the authorized plan sends each of `ids` and holds nothing. */
  const untilAuthorizedPlans = (what: string, ids: readonly string[]) =>
    untilPlan(
      what,
      (seen) => seen.held.length === 0 && ids.every((id) => operationsOf(seen).includes(id)),
      true,
    );
  /** Waits until a plan needs no operation and holds none. */
  const untilSettled = async () => {
    await until(`${node}'s plan needs no operation`, () => plan(), settled);
    say('a second plan needs no operation');
  };

  /** The CLI's `apply` on the guest, with the password on its input when `authorized`. */
  const apply = async (authorized: boolean) => {
    const ran = await guestOrFail().run(
      `HOME="$PWD/home" ./handspike apply --yes${authorized ? ' --sudo-stdin' : ''} --format json`,
      authorized ? new Blob([`${await password()}\n`]) : undefined,
    );
    const result = parsed(applyResultSchema, ran);
    const operations = result.record?.operations ?? [];
    say(
      `handspike apply${authorized ? ' --sudo-stdin' : ''} --yes: exit ${String(ran.code)}, ${result.outcome}${result.reason === undefined ? '' : ` (${result.reason})`}${operations.length === 0 ? '' : `: ${operations.map(({ detail, id, reason, status }) => `${id} ${status}${reason === undefined ? '' : ` ${reason}`} (${detail ?? ''})`).join(', ')}`}`,
    );
    return { code: ran.code, operations, result, stderr: ran.stderr };
  };
  /** An authorized apply, checked to end with every operation completed. */
  const appliedWithSudo = async () => {
    const ran = await apply(true);
    expect(ran.code, ran.stderr).toBe(0);
    expect(ran.result.outcome).toBe('ended');
    expect(ran.operations.filter(({ status }) => status !== 'completed')).toEqual([]);
    return ran.operations;
  };

  /** The CLI's `state` on the guest, as the Node's operator reads it. */
  const state = async (): Promise<StateAnswer> => {
    const ran = await guestOrFail().run(`HOME="$PWD/home" ./handspike state --format json`);
    expect(ran.code, ran.stderr).toBe(0);
    return parsed(stateAnswerSchema, ran);
  };
  const untilState = (what: string, holds: (state: StateAnswer) => boolean) =>
    until(`${node}'s state ${what}`, state, holds);

  // Debian's own apt timers, paused while the test runs.
  const aptTimers = 'apt-daily.timer apt-daily-upgrade.timer';

  beforeAll(async () => {
    const found = await rigStatus({
      stateDir: process.env.HANDSPIKE_RIG_STATE ?? '.scratch/test-rig',
    });
    const linux = found?.machines.find((each) => each.kind === 'linux');
    if (found === null || linux === undefined) {
      throw new Error("Start the rig's linux test machine from the repository root.");
    }
    rig = found;
    machine = linux;
    mkdirSync(scratchRoot, { recursive: true });
    // A short name: the Hub's local socket sits under it, and a Unix socket's path is short.
    scratch = mkdtempSync(join(scratchRoot, 'apt-linux-'));
    database = join(scratch, 'hub', 'hub.db');
    checkout = join(scratch, 'fleet');
    writeIn(checkout, `fleet/hosts/${node}.yaml`, hostFile);
    declare([]);

    guest = guestOf(machine, rig.knownHostsFile, guestFolder, onEnd);
    expect((await guest.reset()).code).toBe(0);

    // No sudo rule grants apt-get without a password, so the default elevation is honest.
    const cleared = await asRoot(`rm -f ${strayRule} ${sudoersFile}`);
    expect(cleared.code, cleared.stderr).toBe(0);
    // Debian's daily apt timers would refresh the index and upgrade packages behind the test's back,
    // and the cleanup would then purge what they brought in. Pause them, and let a run end first.
    // A oneshot unit reads `activating` while it works, never `active`.
    const paused = await asRoot(
      `systemctl stop ${aptTimers}; for unit in apt-daily.service apt-daily-upgrade.service; do while systemctl is-active "$unit" | grep -qE "^(active|activating)$"; do sleep 2; done; done`,
    );
    expect(paused.code, paused.stderr).toBe(0);
    before = await dpkgList();
    for (const name of ['hello', 'tree', 'figlet']) {
      expect(before.get(`${name}:arm64`)?.status ?? 'not-installed', name).not.toBe('installed');
    }

    expect(await dpkg(upgraded)).toBe('unknown');
    const prepared = await asRoot(buildRepository);
    expect(prepared.code, prepared.stderr).toBe(0);
    repository = true;

    const address = gatewayOf(machine);
    const serving = hubServing(database, address, onEnd);
    await serving.start(['bun', hubMain], ['--fleet', checkout]);
    relay = await relayTo(address, serving.port, onEnd);

    const builds = join(scratch, 'builds');
    mkdirSync(builds);
    for (const [program, file] of [
      ['agent', 'handspike-agent'],
      ['cli', 'handspike'],
    ] as const) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one build and copy at a time.
      const built = await compile(program, machine, builds);
      // oxlint-disable-next-line eslint/no-await-in-loop -- as above.
      const copied = await guest.run(
        `umask 077; cat > ${file} && chmod 700 ${file}`,
        Bun.file(built),
      );
      expect(copied.code, copied.stderr).toBe(0);
    }
    expect((await guest.run('mkdir home')).code).toBe(0);

    const pair = (extra: string) =>
      guestOrFail().run(
        `HOME="$PWD/home" ./handspike-agent pair --hub ${shellWord(relay.origin)} --node ${node} --state "$PWD/state"${extra}`,
      );
    const asked = await pair(' --no-wait');
    expect(asked.code, asked.stderr).toBe(0);
    const { code } = z.object({ code: z.string() }).parse(JSON.parse(asked.stdout));
    const approved = await hubCommand(['node', 'approve', node, '--code', code]);
    expect(approved.code, approved.stderr).toBe(0);
    const finished = await pair('');
    expect(finished.code, finished.stderr).toBe(0);
    agent = guest.leave(
      `HOME="$PWD/home" exec ./handspike-agent serve --listen 127.0.0.1:0 --state "$PWD/state" --check-in-interval ${String(checkInSeconds)}`,
    );
    await until(`node list shows ${node} ready`, listedState, (rows) =>
      rows.some((row) => row.node === node && row.state === 'ready'),
    );
    const refreshed = await hubCommand(['node', 'inventory', node, '--refresh']);
    expect(refreshed.code, refreshed.stderr).toBe(0);
  });

  afterEach(({ task }) => {
    if (task.result?.state === 'fail' && agent !== undefined) {
      say(`the Agent said:\n${agent.output().slice(-6000)}`);
    }
  });

  afterAll(async () => {
    try {
      for (const stop of ends.toReversed()) {
        try {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one at a time, in order.
          await stop();
        } catch {
          // Already stopped.
        }
      }
      if (guest !== undefined) {
        if (repository) {
          const removed = await asRoot(
            'rm /etc/apt/sources.list.d/handspike-apt-rig.list && rm -r /var/local/handspike-apt-rig',
          );
          expect(removed.code, removed.stderr).toBe(0);
        }
        // Puts the guest's packages back as dpkg listed them before the test: a package the test
        // brought in is purged, or removed again when only its configuration files were there.
        const released = await asRoot(
          `rm -f ${sudoersFile}; /usr/bin/apt-mark unhold ${upgraded} >/dev/null 2>&1 || true; systemctl start ${aptTimers}`,
        );
        say(`released the sudo rule and the hold: exit ${String(released.code)}`);
        if (before !== undefined) {
          const was = before;
          const now = await dpkgList();
          const purge: string[] = [];
          const remove: string[] = [];
          for (const [name, { status }] of now) {
            const earlier = was.get(name)?.status ?? 'not-installed';
            if (status === earlier) {
              continue;
            }
            if (earlier === 'config-files' && status === 'installed') {
              remove.push(name);
            } else if (earlier === 'not-installed') {
              purge.push(name);
            }
          }
          const apt =
            'DEBIAN_FRONTEND=noninteractive /usr/bin/apt-get -y -q -o DPkg::Lock::Timeout=120';
          const restored = await asRoot(
            [
              ...(purge.length === 0 ? [] : [`${apt} purge ${purge.map(shellWord).join(' ')}`]),
              ...(remove.length === 0 ? [] : [`${apt} remove ${remove.map(shellWord).join(' ')}`]),
              'true',
            ].join(' && '),
          );
          say(
            `restored the guest: purged ${purge.join(', ') || 'nothing'}, removed ${remove.join(', ') || 'nothing'}, exit ${String(restored.code)}`,
          );
          const after = await dpkgList();
          const differ = [...new Set([...was.keys(), ...after.keys()])].filter(
            (name) =>
              (was.get(name)?.status ?? 'not-installed') !==
                (after.get(name)?.status ?? 'not-installed') ||
              (was.get(name)?.status === 'installed' &&
                was.get(name)?.version !== after.get(name)?.version),
          );
          say(`dpkg differs from before the test for: ${differ.join(', ') || 'nothing'}`);
        }
        await guest.remove();
      }
    } finally {
      if (scratch !== '') {
        rmSync(scratch, { force: true, recursive: true });
      }
    }
  });

  test.runIf(process.env.HANDSPIKE_AUTO_RIG === '1')(
    'apt peer pins survive native aliases and disconnected dependency resolution',
    async () => {
      const library = 'handspike-rig-library';
      const client = 'handspike-rig-client';
      const index = 'cd /var/local/handspike-apt-rig';
      const buildPackage = `build() {
          {
            echo "Package: $1"
            echo "Version: $2"
            echo "Architecture: $(dpkg --print-architecture)"
            echo "Maintainer: Example <test@example.com>"
            echo "Description: disposable dependency check"
            if [ -n "$3" ]; then echo "Depends: ${library} (= $3)"; fi
          } > pkg/DEBIAN/control
          deb="$1-$2.deb"
          dpkg-deb --build pkg "$deb"
          {
            cat pkg/DEBIAN/control
            echo "Filename: ./$deb"
            echo "Size: $(stat -c %s "$deb")"
            echo "SHA256: $(sha256sum "$deb" | cut -d' ' -f1)"
            echo
          } > "$1-$2.index"
        }`;
      const prepared = await asRoot(`set -e
        ${index}
        ${buildPackage}
        build ${library} 18.1
        build ${library} 19
        build ${client} 18.1 18.1
        build ${client} 18.2 19
        build ${client} 18.3 18.1
        cat *-18.1.index > Packages
        apt-get update --error-on=any
        apt-get -y install ${client}=18.1
        umask 0337
        printf '%s\\n' ${shellWord(sudoersRule)} > ${sudoersFile}
        /usr/sbin/visudo -cqf ${sudoersFile}`);
      expect(prepared.code, prepared.stderr).toBe(0);
      const arch = (await guestOrFail().run('dpkg --print-architecture')).stdout.trim();
      const layer = `layers/host-${node}/packages.yaml`;
      writeIn(checkout, `fleet/hosts/${node}.yaml`, `${hostFile}packageUpdateInterval: 15\n`);
      writeIn(
        checkout,
        'layers/base/packages.yaml',
        `items: [{manager: apt, name: ${library}, version: latest, autoUpdate: true}]`,
      );
      writeIn(
        checkout,
        layer,
        packagesFile([{ name: `${library}:${arch}`, version: '18.1' }], 'user'),
      );
      const conflict = await untilPlan(
        'reports both names of the same package',
        (p) => describePlan(p).join(' ').includes('declare only one') && p.held.length === 2,
      );
      expect(operationsOf(conflict)).toEqual(['packages.updates:policy']);
      expect(describePlan(conflict).join(' ')).toContain('withdraw all automatic upgrades');

      writeIn(checkout, 'layers/base/packages.yaml', 'items: []\n');
      writeIn(
        checkout,
        layer,
        `inventory: false\napt: {elevation: user}\nitems:
  - {manager: apt, name: ${library}, version: "18.1"}
  - {manager: apt, name: ${client}, version: ">=18 <19", autoUpdate: true}
`,
      );
      await untilAuthorizedPlans('grants the client upgrade with a pinned library', [
        'packages.updates:policy',
        itemOf(client),
        itemOf(library),
      ]);
      const grant = await apply(false);
      expect(grant.code, grant.stderr).toBe(0);
      await untilSettled();
      const publish = async (files: string) => {
        const ran = await asRoot(`${index} && cat ${files} >> Packages`);
        expect(ran.code, ran.stderr).toBe(0);
      };
      const audit = async () =>
        parsed(
          z.array(z.looseObject({ event: z.string(), reason: z.string(), source: z.string() })),
          await hubCommand(['node', 'activity', node]),
        ).filter((row) => row.source === 'agent');
      relay.hold(true);
      try {
        await publish(`${library}-19.index ${client}-18.2.index`);
        await until(
          'the Agent refreshed the candidate',
          () => guestOrFail().run(`apt-cache policy ${client}`),
          (ran) => ran.stdout.includes('Candidate: 18.2'),
        );
        const unguarded = await guestOrFail().run(
          `LC_ALL=C apt-get -s install --only-upgrade --no-remove ${client}=18.2`,
        );
        expect(unguarded.stdout).toContain(`Inst ${library} [18.1] (19`);
        expect(await dpkg(library)).toBe('ii 18.1');
      } finally {
        relay.hold(false);
      }
      const held = await until('the pin hold replays', audit, (rows) =>
        rows.some((row) => row.event === 'held'),
      );
      expect(held).toMatchObject([{ event: 'held', reason: expect.stringContaining(library) }]);
      expect(await dpkg(client)).toBe('ii 18.1');
      expect(await dpkg(library)).toBe('ii 18.1');
      say('native alias conflicted and 18.2 was held because it required library 19');
      relay.hold(true);
      try {
        await publish(`${client}-18.3.index`);
        await until(
          'a compatible upgrade runs offline',
          () => dpkg(client),
          (seen) => seen === 'ii 18.3',
        );
        expect(await dpkg(library)).toBe('ii 18.1');
        expect((await guestOrFail().run(`apt-mark showauto ${library}`)).stdout.trim()).toBe(
          library,
        );
      } finally {
        relay.hold(false);
      }
      await untilSettled();
      expect((await audit()).map((row) => row.event)).toEqual([
        'held',
        'cleared',
        'started',
        'completed',
      ]);
      say('18.3 completed offline with the library still automatic at 18.1');

      // The same dependency under a range: its own opt-in and bounds decide, still offline.
      const offer = async (files: string) => {
        const ran = await asRoot(`${index} && cat ${files} > Packages`);
        expect(ran.code, ran.stderr).toBe(0);
      };
      const settledIndex = `${library}-18.1.index ${client}-18.1.index ${client}-18.3.index`;
      const declareLibrary = async (fields: string) => {
        await offer(settledIndex);
        expect((await asRoot('apt-get update --error-on=any')).code).toBe(0);
        writeIn(
          checkout,
          layer,
          `inventory: false\napt: {elevation: user}\nitems:
  - {manager: apt, name: ${library}, ${fields}}
  - {manager: apt, name: ${client}, version: ">=18 <19", autoUpdate: true}
`,
        );
        // The Agent can report again before its connection for calls is back.
        await until(
          'the reconnected Agent refreshes its inventory',
          () => hubCommand(['node', 'inventory', node, '--refresh']),
          (ran) => ran.code === 0,
        );
        await untilAuthorizedPlans('replaces the permission of the library', [
          'packages.updates:policy',
        ]);
        const applied = await apply(false);
        expect(applied.code, applied.stderr).toBe(0);
        await untilSettled();
      };
      const untilHeld = (reason: string) =>
        until(`the hold replays: ${reason}`, audit, (rows) =>
          rows.some((row) => row.reason.includes(reason)),
        );
      const built = await asRoot(`set -e
        ${index}
        ${buildPackage}
        build ${library} 18.2
        build ${client} 18.4 18.2
        build ${client} 18.5 19`);
      expect(built.code, built.stderr).toBe(0);
      const compatible = `${settledIndex} ${library}-18.2.index ${client}-18.4.index`;

      await declareLibrary('version: ">=18 <19"');
      relay.hold(true);
      try {
        await offer(compatible);
        await until(
          'the Agent refreshed 18.4',
          () => guestOrFail().run(`apt-cache policy ${client}`),
          (ran) => ran.stdout.includes('Candidate: 18.4'),
        );
      } finally {
        relay.hold(false);
      }
      await untilHeld(`move ${library} from 18.1 to 18.2, which has no permission`);
      expect(await dpkg(client)).toBe('ii 18.3');
      expect(await dpkg(library)).toBe('ii 18.1');
      say('18.4 was held because the library has a range and no opt-in');

      await declareLibrary('version: ">=18 <19", autoUpdate: true');
      relay.hold(true);
      try {
        await offer(compatible);
        await until(
          'the client and the library advance together offline',
          async () => [await dpkg(client), await dpkg(library)].join(' '),
          (seen) => seen === 'ii 18.4 ii 18.2',
        );
        await offer(`${compatible} ${library}-19.index ${client}-18.5.index`);
        await until(
          'the Agent refreshed 18.5',
          () => guestOrFail().run(`apt-cache policy ${client}`),
          (ran) => ran.stdout.includes('Candidate: 18.5'),
        );
      } finally {
        relay.hold(false);
      }
      await untilHeld(`move ${library} from 18.2 to 19, outside >=18 <19`);
      expect(await dpkg(client)).toBe('ii 18.4');
      expect(await dpkg(library)).toBe('ii 18.2');
      say('18.4 moved the library within its range, and 18.5 was held because it required 19');
    },
  );

  test.runIf(process.env.HANDSPIKE_AUTO_RIG === '1')(
    'automatic apt upgrades while disconnected',
    async () => {
      const index = 'cd /var/local/handspike-apt-rig';
      const prepared = await asRoot(`set -e
      ${index}
      cat 18.1.index > Packages
      apt-get update --error-on=any
      apt-get -y install ${upgraded}=18.1
      umask 0337
      printf '%s\\n' ${shellWord(sudoersRule)} > ${sudoersFile}
      /usr/sbin/visudo -cqf ${sudoersFile}`);
      expect(prepared.code, prepared.stderr).toBe(0);
      expect(await dpkg(upgraded)).toBe('ii 18.1');
      writeIn(checkout, `fleet/hosts/${node}.yaml`, `${hostFile}packageUpdateInterval: 15\n`);
      const policy = 'packages.updates:policy';
      const recipe = `inventory: false\napt: {elevation: user}\nitems: [{manager: apt, name: ${upgraded}, version: ">=18 <19", autoUpdate: true}]\n`;
      writeIn(checkout, `layers/host-${node}/packages.yaml`, recipe);
      await untilAuthorizedPlans('offers the bounded upgrade policy', [policy, itemOf(upgraded)]);
      const granted = await apply(false);
      expect(granted.code, granted.stderr).toBe(0);
      await untilSettled();
      const audit = async () =>
        parsed(
          z.array(z.looseObject({ event: z.string(), occurredAt: z.string(), source: z.string() })),
          await hubCommand(['node', 'activity', node]),
        ).filter((row) => row.source === 'agent');
      relay.hold(true);
      try {
        expect((await asRoot(`${index} && cat 18.2.index >> Packages`)).code).toBe(0);
        const after = await until(
          'the disconnected Agent upgrades',
          () => dpkg(upgraded),
          (seen) => seen === 'ii 18.2',
        );
        say(`disconnected dpkg 18.1 -> ${after}`);
        expect(await audit()).toEqual([]);
      } finally {
        relay.hold(false);
      }
      await until('reconnection', listedState, (rows) =>
        rows.some((r) => r.node === node && r.state === 'ready'),
      );
      await untilSettled();
      const completed = (await audit()).find((entry) => entry.event === 'completed')!;
      const verified = await untilState(
        'the Agent verifies 18.2 and rechecks locally',
        (seen) =>
          rowOf(seen, upgraded)?.versions[0] === '18.2' &&
          seen.drift?.things.length === 0 &&
          seen.drift.checkedAt >= completed.occurredAt,
      );
      say(
        `after reconnect ${JSON.stringify(rowOf(verified, upgraded))}, drift ${JSON.stringify(verified.drift)}`,
      );
      relay.hold(true);
      try {
        expect((await asRoot(`${index} && cat 19.index >> Packages`)).code).toBe(0);
        await until(
          'the guest sees preferred 19',
          () => guestOrFail().run(`apt-cache policy ${upgraded}`),
          (ran) => ran.stdout.includes('Candidate: 19'),
        );
        expect(await dpkg(upgraded)).toBe('ii 18.2');
      } finally {
        relay.hold(false);
      }
      await until('reconnection', listedState, (rows) =>
        rows.some((r) => r.node === node && r.state === 'ready'),
      );
      await untilPlan(
        'holds preferred 19',
        (seen) => heldOf(seen, upgraded)?.reason.kind === 'requires-held',
      );
      const activity = await until(
        'one attempt and the hold replayed',
        audit,
        (rows) => rows.length >= 3,
      );
      say(`activity ${JSON.stringify(activity)}`);
      expect(activity).toMatchObject([
        { candidate: '18.2', event: 'started', from: ['18.1'] },
        { event: 'completed', to: ['18.2'] },
        { candidate: '19', event: 'held' },
      ]);
      writeIn(
        checkout,
        `layers/host-${node}/packages.yaml`,
        recipe.replace('autoUpdate: true', 'autoUpdate: false'),
      );
      const withdrawn = await apply(false);
      expect(withdrawn.operations).toMatchObject([{ id: policy, status: 'completed' }]);
      await untilPlan(
        'no outstanding permission change',
        (seen) => !operationsOf(seen).includes(policy),
      );
      const settledAudit = await audit();
      expect(settledAudit.at(-1)?.event).toBe('cleared');
      expect(settledAudit.filter((row) => row.event === 'started')).toHaveLength(1);
      expect(await dpkg(upgraded)).toBe('ii 18.2');
      // Settle the ordinary apply that still owes the held item before offering a new version.
      const restore = await asRoot(
        `${index} && cat 18.1.index 18.2.index > Packages && apt-get update --error-on=any`,
      );
      expect(restore.code, restore.stderr).toBe(0);
      expect((await hubCommand(['node', 'inventory', node, '--refresh'])).code).toBe(0);
      await untilSettled();
      await untilState('the Hub finishes the outstanding apply', (seen) => !seen.behind);
      const next = await asRoot(
        `${index} && cat 18.1.index 18.2.index 18.3.index > Packages && apt-get update --error-on=any`,
      );
      expect(next.code, next.stderr).toBe(0);
      const refreshed = await hubCommand(['node', 'inventory', node, '--refresh']);
      expect(refreshed.code, refreshed.stderr).toBe(0);
      const eligible = await state();
      expect(rowOf(eligible, upgraded)?.candidate).toBe('18.3');
      const deadline = Date.parse(eligible.drift!.checkedAt) + 20000;
      await untilState(
        'another scheduled check passes after opt-out',
        (seen) => seen.drift !== undefined && Date.parse(seen.drift.checkedAt) >= deadline,
      );
      expect(await dpkg(upgraded)).toBe('ii 18.2');
      expect(await audit()).toEqual(settledAudit);
      say(
        'opt-out cleared the hold, inventory --refresh exposed eligible 18.3, dpkg still lists 18.2',
      );
    },
  );

  test('under the default elevation, apt changes wait for an authorized apply', async () => {
    declare([{ name: 'hello' }, { name: 'iperf3' }]);
    const planned = await untilPlan(
      'holds both installs as needing sudo',
      (seen) =>
        ['hello', 'iperf3'].every((name) => heldOf(seen, name)?.needsSudo === 'declared') &&
        seen.run.length === 0,
    );
    for (const name of ['hello', 'iperf3']) {
      const held = heldOf(planned, name);
      say(`held: ${JSON.stringify(held)}`);
      expect(held).toMatchObject({ elevation: 'sudo', reason: { kind: 'attended' } });
    }

    // The Node's own plan names the authorized apply.
    const cliPlan = await guestOrFail().run(`HOME="$PWD/home" ./handspike plan --format json`);
    expect(cliPlan.code, cliPlan.stderr).toBe(0);
    const answer = parsed(planAnswerSchema, cliPlan);
    const next = answer.outcome === 'planned' ? answer.plan.next : undefined;
    say(`handspike plan names: ${next ?? '(nothing)'}`);
    expect(next).toBe(authorizedNext);

    const ordinary = await apply(false);
    expect(ordinary.code, ordinary.stderr).toBe(needsSudoExit);
    expect(ordinary.result).toMatchObject({
      next: authorizedNext,
      outcome: 'held',
      reason: 'needs-sudo',
    });
    expect(ordinary.result.record).toBeUndefined();
    expect(await dpkg('hello')).not.toMatch(/^ii/u);
    expect(await dpkg('iperf3')).not.toMatch(/^ii/u);
  });

  test('an authorized apply refreshes the index and installs', async () => {
    await untilAuthorizedPlans('installs both', [itemOf('hello'), itemOf('iperf3')]);
    const refreshedBefore = await indexTime();
    const known = (await state()).packages?.apt?.refreshedAt ?? null;
    const operations = await appliedWithSudo();
    expect(operations.map(({ id }) => id).toSorted()).toEqual(
      [itemOf('hello'), itemOf('iperf3')].toSorted(),
    );
    const refreshedAfter = await indexTime();
    say(
      `index lists newest change: ${new Date(refreshedBefore * 1000).toISOString()} -> ${new Date(refreshedAfter * 1000).toISOString()}`,
    );
    expect(refreshedAfter).toBeGreaterThan(refreshedBefore);
    for (const name of ['hello', 'iperf3']) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one query at a time.
      const listed = await dpkg(name);
      say(`dpkg ${name}: ${listed}`);
      expect(listed).toMatch(/^ii /u);
    }
    await untilSettled();
    const reported = await untilState(
      'reports both installed and the newer refresh',
      (seen) =>
        ['hello', 'iperf3'].every((name) => rowOf(seen, name)?.declared === true) &&
        seen.packages?.apt?.refreshedAt !== known,
    );
    refreshedAt = reported.packages?.apt?.refreshedAt ?? undefined;
    say(`index refreshed at: ${known ?? '(none)'} -> ${refreshedAt ?? ''}`);
    expect(rowOf(reported, 'hello')).toMatchObject({
      declared: true,
      installedByHandspike: true,
      reason: 'direct',
    });
  });

  test("a held package's upgrade is held, naming the hold, and left as it is", async () => {
    // Installed at the older version outside Handspike, then pinned with apt-mark hold.
    const installed = await asRoot(
      `DEBIAN_FRONTEND=noninteractive /usr/bin/apt-get -y -q -o DPkg::Lock::Timeout=120 install ${shellWord(`${upgraded}=${older}`)} && /usr/bin/apt-mark hold ${shellWord(upgraded)}`,
    );
    expect(installed.code, installed.stderr).toBe(0);
    expect(await dpkg(upgraded)).toBe(`hi ${older}`);
    const declared: Declared[] = [
      { name: 'hello' },
      { name: 'iperf3' },
      { name: upgraded, version: 'latest' },
    ];
    declare(declared);
    const planned = await untilPlan(
      `holds ${upgraded}`,
      (seen) => {
        const held = heldOf(seen, upgraded);
        return held?.reason.kind === 'requires-held' && held.reason.operation === holdOf(upgraded);
      },
      true,
    );
    say(`hold: ${JSON.stringify(heldOf(planned, upgraded))}`);
    expect(operationsOf(planned)).not.toContain(itemOf(upgraded));
    const outdated = await untilState(`reports ${upgraded} outdated and held`, (seen) =>
      Boolean(rowOf(seen, upgraded)?.outdated && rowOf(seen, upgraded)?.held),
    );
    say(`state: ${JSON.stringify(rowOf(outdated, upgraded))}`);
    // The install outside Handspike downloaded a package but refreshed nothing.
    say(`index refreshed at, after that install: ${outdated.packages?.apt?.refreshedAt ?? ''}`);
    expect(outdated.packages?.apt?.refreshedAt).toBe(refreshedAt);
    expect(rowOf(outdated, upgraded)).toMatchObject({
      declared: true,
      installedByHandspike: false,
      versions: [older],
    });

    const whileHeld = await apply(true);
    expect(whileHeld.code, whileHeld.stderr).toBe(heldExit);
    expect(whileHeld.result.outcome).toBe('held');
    expect(whileHeld.operations.map(({ id }) => id)).not.toContain(itemOf(upgraded));
    const listed = await dpkg(upgraded);
    say(`dpkg ${upgraded} after the apply: ${listed}`);
    expect(listed).toBe(`hi ${older}`);

    const unheld = await asRoot(`/usr/bin/apt-mark unhold ${shellWord(upgraded)}`);
    expect(unheld.code, unheld.stderr).toBe(0);
  });

  test('a Debian pin stays fixed and a range holds the preferred candidate even with its older version listed', async () => {
    const declareVersion = (version: string) =>
      declare([{ name: 'hello' }, { name: 'iperf3' }, { name: upgraded, version }]);
    declareVersion(older);
    // The held apply left the Node behind. Recording the pin changes no package, so it needs no
    // sudo and reaches the Node by catch-up.
    await untilSettled();
    expect(await dpkg(upgraded)).toBe(`ii ${older}`);
    declareVersion('>=18 <19');
    await untilAuthorizedPlans('plans 18.2', [itemOf(upgraded)]);
    const publish = await asRoot('cd /var/local/handspike-apt-rig && cat 19.index >> Packages');
    expect(publish.code, publish.stderr).toBe(0);
    const changed = await apply(true);
    expect(changed.operations).toContainEqual(
      expect.objectContaining({
        detail: expect.stringContaining('19 is outside'),
        id: itemOf(upgraded),
        status: 'failed',
      }),
    );
    expect(await dpkg(upgraded)).toBe('ii 18.1');
    const held = await untilState(
      'shows the range hold',
      (seen) =>
        rowOf(seen, upgraded)?.update?.status === 'held' &&
        JSON.stringify(rowOf(seen, upgraded)?.update).includes('outside'),
    );
    say(`range hold: ${JSON.stringify(rowOf(held, upgraded))}`);
    expect(rowOf(held, upgraded)).toMatchObject({
      candidate: '19',
      outdated: true,
      versions: [older],
    });
    expect((await apply(true)).code).toBe(heldExit);
    expect(await dpkg(upgraded)).toBe(`ii ${older}`);
  });

  test('the same range upgrades once apt prefers 18.2 again', async () => {
    const restored = await asRoot(
      'cd /var/local/handspike-apt-rig && cat 18.1.index 18.2.index > Packages && apt-get update --error-on=any',
    );
    expect(restored.code, restored.stderr).toBe(0);
    const planned = await untilAuthorizedPlans('plans the upgrade', [itemOf(upgraded)]);
    say(`plan: ${planned.run.map(({ description }) => description).join('; ')}`);
    await appliedWithSudo();
    const listed = await dpkg(upgraded);
    say(`dpkg ${upgraded} after the upgrade: ${listed} (was ${older})`);
    expect(listed).toBe(`ii ${candidate}`);
    await untilSettled();
    const current = await untilState(
      `reports ${upgraded} current`,
      (seen) => rowOf(seen, upgraded)?.outdated === false,
    );
    expect(rowOf(current, upgraded)).toMatchObject({ held: false, versions: [candidate] });
    declare([{ name: 'hello' }, { name: 'iperf3' }, { name: upgraded, version: 'latest' }]);
    await untilAuthorizedPlans('records latest', [itemOf(upgraded)]);
    await appliedWithSudo();
    await untilSettled();
  });

  test('state: absent removes a package and keeps its configuration files', async () => {
    // libiperf0 is iperf3's library: removing it would remove iperf3 too, so it is held.
    declare([
      { name: 'hello' },
      { name: 'iperf3' },
      { name: upgraded, version: 'latest' },
      { name: 'libiperf0', state: 'absent' },
    ]);
    const planned = await untilPlan(
      'holds the removal that takes iperf3',
      (seen) => {
        const held = heldOf(seen, 'libiperf0');
        return held?.reason.kind === 'requires-held' && held.reason.operation.includes('removes');
      },
      true,
    );
    const held = heldOf(planned, 'libiperf0');
    say(`removal hold: ${JSON.stringify(held)}`);
    expect(held?.reason).toMatchObject({ operation: 'packages:apt:removes:iperf3' });
    expect(planned.run).toEqual([]);

    declare([
      { name: 'hello' },
      { name: 'iperf3', state: 'absent' },
      { name: upgraded, version: 'latest' },
    ]);
    await untilAuthorizedPlans('removes iperf3', [itemOf('iperf3')]);
    await appliedWithSudo();
    const listed = await dpkg('iperf3');
    say(`dpkg iperf3 after the removal: ${listed}`);
    expect(listed).toMatch(/^rc /u);
    expect(await dpkg('libiperf0')).toMatch(/^ii /u);
    await untilSettled();
    const reported = await untilState(
      'drops iperf3',
      (seen) => rowOf(seen, 'iperf3') === undefined,
    );
    say(`libiperf0 state: ${JSON.stringify(rowOf(reported, 'libiperf0'))}`);
    expect(rowOf(reported, 'libiperf0')).toMatchObject({ declared: false, reason: 'dependency' });
  });

  test('a withdrawn declaration changes nothing and leaves the package undeclared', async () => {
    const was = await dpkg('hello');
    declare([
      { name: 'iperf3', state: 'absent' },
      { name: upgraded, version: 'latest' },
    ]);
    // A plan from before the capture of the new selection holds the other apt items until it comes.
    const planned = await untilPlan(
      'retires hello',
      (seen) => seen.held.length === 0 && operationsOf(seen).includes(itemOf('hello')),
    );
    say(`plan: ${planned.run.map(({ description }) => description).join('; ')}`);
    expect(planned.held).toEqual([]);
    const ran = await apply(false);
    expect(ran.code, ran.stderr).toBe(0);
    expect(ran.operations.map(({ id, status }) => [id, status])).toEqual([
      [itemOf('hello'), 'completed'],
    ]);
    expect(await dpkg('hello')).toBe(was);
    await untilSettled();
    const reported = await untilState(
      'reports hello undeclared',
      (seen) => rowOf(seen, 'hello')?.declared === false,
    );
    say(`hello state: ${JSON.stringify(rowOf(reported, 'hello'))}`);
    expect(rowOf(reported, 'hello')).toMatchObject({ declared: false, reason: 'direct' });
  });

  test('handspike state reports the apt rows and the index', async () => {
    const reported = await state();
    const apt = reported.packages?.apt;
    expect(apt).toMatchObject({ installed: true, interrupted: false });
    expect(apt?.refreshedAt).toMatch(/^\d{4}-\d\d-\d\dT/u);
    const outdated = aptRows(reported).filter((row) => row.outdated === true);
    say(
      `${String(aptRows(reported).length)} apt rows, ${String(outdated.length)} outdated: ${outdated
        .slice(0, 5)
        .map((row) => `${row.name} ${row.versions.join(' ')}`)
        .join(', ')}`,
    );
    expect(rowOf(reported, upgraded)).toMatchObject({ declared: true, outdated: false });

    const shown = await guestOrFail().run(`HOME="$PWD/home" ./handspike state`);
    expect(shown.code, shown.stderr).toBe(0);
    const lines = `${shown.stdout}\n${shown.stderr}`.split('\n');
    const index = lines.find((line) => line.includes('apt package index last refreshed at'));
    const shownRows = lines.filter((line) =>
      new RegExp(`^\\s*apt (hello|libiperf0|${upgraded}) `, 'u').test(line),
    );
    const anOutdated = lines.find((line) => /^\s*apt \S+ .*\boutdated\b/u.test(line));
    say(
      `handspike state:\n${[index ?? '(no index line)', ...shownRows, anOutdated ?? '(none outdated)'].join('\n')}`,
    );
    expect(index).toBeDefined();
    expect(shownRows.some((line) => /apt hello \S+ \(undeclared, direct/u.test(line))).toBe(true);
    expect(shownRows.some((line) => /apt libiperf0 \S+ \(undeclared, dependency/u.test(line))).toBe(
      true,
    );
    expect(
      shownRows.some((line) => line.includes(`apt ${upgraded} ${candidate} (declared, `)),
    ).toBe(true);
    if (outdated.length > 0) {
      expect(anOutdated).toBeDefined();
    }
  });

  test('an installed package is taken under management without sudo, and an unfinished one holds every apt change', async () => {
    const kept: Declared[] = [
      { name: 'iperf3', state: 'absent' },
      { name: upgraded, version: 'latest' },
    ];
    // `hello` is installed and undeclared. The default elevation asks for sudo only to change it.
    declare([...kept, { name: 'hello' }]);
    const adopts = await untilPlan(
      'takes hello under management',
      (seen) => seen.held.length === 0 && operationsOf(seen).includes(itemOf('hello')),
    );
    expect(adopts.run).toHaveLength(1);
    expect(adopts.run[0]?.needsSudo).toBeUndefined();
    const adopted = await apply(false);
    expect(adopted.code, adopted.stderr).toBe(0);
    expect(adopted.operations).toMatchObject([{ id: itemOf('hello'), status: 'completed' }]);
    await untilSettled();

    // Its configuration script fails until the operator repairs what it needs.
    const broken = 'handspike-rig-broken';
    const repaired = '/var/local/handspike-apt-rig/repaired';
    const left = await asRoot(`cd /var/local/handspike-apt-rig
      mkdir -p broken/DEBIAN
      printf 'Package: ${broken}\nVersion: 1:2.0-1\nArchitecture: all\nMaintainer: Example <test@example.com>\nDescription: disposable\n' > broken/DEBIAN/control
      printf '#!/bin/sh\ntest -e ${repaired}\n' > broken/DEBIAN/postinst
      chmod 755 broken/DEBIAN/postinst
      dpkg-deb --build broken broken.deb && ! dpkg -i broken.deb`);
    expect(left.code, left.stderr).toBe(0);
    expect(await dpkg(broken)).toBe('iF 1:2.0-1');
    const named = `${broken} 1:2.0-1 (half-configured)`;
    declare([...kept, { name: 'hello', state: 'absent' }]);
    const planned = await untilPlan(
      'holds the removal of hello',
      (seen) => JSON.stringify(heldOf(seen, 'hello')?.reason ?? '').includes(named),
      true,
    );
    say(`unfinished hold: ${JSON.stringify(heldOf(planned, 'hello'))}`);
    expect(JSON.stringify(heldOf(planned, 'hello')?.reason)).toContain('sudo dpkg --configure -a');
    expect(planned.run).toEqual([]);
    expect((await apply(true)).code).toBe(heldExit);
    expect(await dpkg('hello')).toMatch(/^ii /u);
    expect(await dpkg(broken)).toBe('iF 1:2.0-1');
    const shown = await guestOrFail().run(`HOME="$PWD/home" ./handspike state`);
    expect(`${shown.stdout}${shown.stderr}`).toContain(named);

    const repair = await asRoot(`touch ${repaired} && dpkg --configure -a`);
    expect(repair.code, repair.stderr).toBe(0);
    await untilAuthorizedPlans('removes hello after the repair', [itemOf('hello')]);
    await appliedWithSudo();
    expect(await dpkg('hello')).not.toMatch(/^ii/u);
    say(`dpkg ${broken} after the repair: ${await dpkg(broken)}`);
    declare(kept);
    await untilPlan('retires nothing more', (seen) => seen.held.length === 0);
    await untilSettled();
  });

  test('apt.elevation user installs through a sudo rule, and discovers a need without one', async () => {
    const kept: Declared[] = [
      { name: 'iperf3', state: 'absent' },
      { name: upgraded, version: 'latest' },
    ];
    const ruled = await asRoot(
      `umask 0337; printf '%s\\n' ${shellWord(sudoersRule)} > ${sudoersFile}.new && /usr/sbin/visudo -cqf ${sudoersFile}.new && mv ${sudoersFile}.new ${sudoersFile}`,
    );
    expect(ruled.code, ruled.stderr).toBe(0);
    declare([...kept, { name: 'tree' }], 'user');
    const planned = await untilPlan(
      'sends the install with ordinary work',
      (seen) => seen.held.length === 0 && operationsOf(seen).includes(itemOf('tree')),
    );
    const sent = planned.run.find(({ operation }) => operation.id === itemOf('tree'));
    say(`sent: ${JSON.stringify({ elevation: sent?.elevation, needsSudo: sent?.needsSudo })}`);
    expect(sent?.elevation).toBe('user');
    expect(sent?.needsSudo).toBeUndefined();
    const ruledApply = await apply(false);
    expect(ruledApply.code, ruledApply.stderr).toBe(0);
    expect(ruledApply.result.outcome).toBe('ended');
    const tree = await dpkg('tree');
    say(`dpkg tree: ${tree}`);
    expect(tree).toMatch(/^ii /u);
    await untilSettled();

    const unruled = await asRoot(`rm ${sudoersFile}`);
    expect(unruled.code, unruled.stderr).toBe(0);
    declare([...kept, { name: 'tree' }, { name: 'figlet' }], 'user');
    await untilPlan(
      'sends the next install with ordinary work',
      (seen) => seen.held.length === 0 && operationsOf(seen).includes(itemOf('figlet')),
    );
    const discovered = await apply(false);
    expect(discovered.code, discovered.stderr).toBe(needsSudoExit);
    expect(discovered.result).toMatchObject({ next: authorizedNext, reason: 'needs-sudo' });
    expect(discovered.operations).toMatchObject([
      { id: itemOf('figlet'), reason: 'needs-sudo', status: 'failed' },
    ]);
    expect(await dpkg('figlet')).not.toMatch(/^ii/u);

    const next = await untilPlan(
      'holds the discovered need',
      (seen) => heldOf(seen, 'figlet')?.needsSudo === 'discovered',
    );
    say(`next plan holds: ${JSON.stringify(heldOf(next, 'figlet'))}`);
    expect(next.run).toEqual([]);

    // An authorized apply completes it.
    await untilAuthorizedPlans('sends the held install', [itemOf('figlet')]);
    await appliedWithSudo();
    expect(await dpkg('figlet')).toMatch(/^ii /u);
  });

  test('a second plan after the applies settle needs no operation', async () => {
    await untilSettled();
    const reported = await state();
    for (const name of ['tree', 'figlet', upgraded]) {
      expect(rowOf(reported, name)?.declared, name).toBe(true);
    }
  });
});
