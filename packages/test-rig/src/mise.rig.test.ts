import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { planAnswerSchema, runRecordSchema, stateAnswerSchema } from '@handspike/api/requests.js';
import type { PlanView, StateAnswer } from '@handspike/api/requests.js';
import { miseInstaller } from '@handspike/engine/packages/setup.js';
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

// The mise package adapter (docs/packages.md) on the rig's disposable machines, with the shipped
// programs, as delivery.rig.test.ts runs them: the Hub's `serve` and its own commands on the Mac
// from the checkout, over a scratch database and a scratch Fleet configuration checkout, reached by
// the guest through the relay on the Mac; the Agent and the CLI, compiled for the guest, run there
// as the rig's account in one folder of its home. Each Node is paired by approval, so the Hub
// holds no SSH route to it, and every change reaches the guest over the Agent connection.
//
// Two Nodes share each guest, each with its own home folder and state folder, so neither sees the
// other's mise: `node-a` starts with no mise anywhere and gets it from the setup step, and `node-b`
// has mise installed in its home before the Hub plans, outside Handspike, with the same pinned
// installer. mise runs online: the setup step downloads its release, and mise downloads each tool.
//
// The tests of a machine run in order, each from where the one before left it.

const runs = process.env.HANDSPIKE_RIG === '1';
const minute = 60 * 1000;
vi.setConfig({ hookTimeout: 15 * minute, testTimeout: 10 * minute });

/**
 * The Agents' check-in interval, in seconds. Short, because a declaration the Hub's checkout
 * changes, or a file the test writes on the guest, reaches the Hub's plan at the next capture.
 */
const checkInSeconds = 20;
const settleMs = 4 * minute;
/** The folder on the guest, under the account's home. */
const guestFolder = 'handspike-mise';

const fresh = nodeIdentitySchema.parse('node-a');
const adopted = nodeIdentitySchema.parse('node-b');
type NodeName = typeof fresh;
/** Each Node's home and state folder on the guest, in the guest folder. */
const homeOf = (node: NodeName) => (node === fresh ? 'home-a' : 'home-b');
const stateOf = (node: NodeName) => (node === fresh ? 'state-a' : 'state-b');

const setupStep = 'scripts.step:packages.mise';
const itemOf = (name: string) => `packages.item:mise:${name}`;
const handspikeToml = '.config/mise/conf.d/handspike.toml';
const configToml = '.config/mise/config.toml';

const applyResultSchema = z.object({
  outcome: z.string(),
  run: runRecordSchema.optional(),
});
const listedSchema = z.array(z.looseObject({ node: z.string(), state: z.string() }));
const installedSchema = z.record(
  z.string(),
  z.array(z.object({ installed: z.boolean(), version: z.string() })),
);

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

/** The Node's file in the Fleet configuration. */
const hostFile = (node: NodeName, machine: Machine) =>
  [
    `name: ${node}`,
    `os: ${machine.kind === 'linux' ? 'debian' : 'darwin'}`,
    `checkInInterval: ${String(checkInSeconds)}`,
    'grants: [apply]',
    '',
  ].join('\n');

/** A mise item as `packages.yaml` declares it, in YAML's flow form. */
type Declared = { name: string; version?: string; state?: 'absent' };
const packagesFile = (items: readonly Declared[]) =>
  `items:\n${items
    .map(
      ({ name, state, version }) =>
        `  - {manager: mise, name: ${name}${version === undefined ? '' : `, version: ${JSON.stringify(version)}`}${state === undefined ? '' : `, state: ${state}`}}\n`,
    )
    .join('')}`;

const operationsOf = (plan: PlanView | undefined) =>
  plan?.run.map(({ operation }) => operation.id) ?? [];
const settled = (plan: PlanView | undefined) =>
  plan !== undefined && plan.run.length === 0 && plan.held.length === 0;

const miseRows = (state: StateAnswer) => state.packages?.mise?.rows ?? [];
const rowOf = (state: StateAnswer, name: string) =>
  miseRows(state).find((row) => row.name === name);

for (const kind of ['linux', 'macos'] as const) {
  /** Prints a key line of the proof, for the report of a run. */
  const say = (line: string) => {
    console.info(`[mise ${kind}] ${line}`);
  };
  describe.runIf(runs)(`the mise adapter on the ${kind} guest`, () => {
    let rig: Rig;
    let machine: Machine;
    let scratch = '';
    let database = '';
    let checkout = '';
    let relay: Awaited<ReturnType<typeof relayTo>>;
    let guest: Guest;
    const agents = new Map<NodeName, GuestProgram>();
    const ends: (() => Promise<void> | void)[] = [];
    const onEnd: OnEnd = (stop) => {
      ends.push(stop);
    };
    let movedAside = false;

    const hubCommand = (argv: readonly string[]) =>
      runOnMac(['bun', hubMain, ...argv, '--database', database]);
    const declare = (node: NodeName, items: readonly Declared[]) => {
      writeIn(checkout, `layers/host-${node}/packages.yaml`, packagesFile(items));
    };

    const listedState = async () =>
      parsed(listedSchema, await hubCommand(['node', 'list', '--fleet', checkout]));
    /** The Hub's plan for the Node, or undefined while it makes none. */
    const plan = async (node: NodeName): Promise<PlanView | undefined> => {
      const ran = await hubCommand(['node', 'plan', node, '--fleet', checkout]);
      const answer = parsed(planAnswerSchema, ran);
      return answer.outcome === 'planned' ? answer.plan : undefined;
    };
    const untilPlan = async (
      node: NodeName,
      what: string,
      holds: (plan: PlanView) => boolean,
    ): Promise<PlanView> =>
      (await until(
        `${node}'s plan ${what}`,
        () => plan(node),
        (seen) => seen !== undefined && holds(seen),
      )) as PlanView;
    /** Waits until the plan sends each of `ids` and holds nothing, as after a fresh capture. */
    const untilPlans = (node: NodeName, what: string, ids: readonly string[]) =>
      untilPlan(
        node,
        what,
        (seen) => seen.held.length === 0 && ids.every((id) => operationsOf(seen).includes(id)),
      );
    /** Waits until a second plan needs no operation and holds none. */
    const untilSettled = async (node: NodeName) => {
      await until(`${node}'s plan needs no operation`, () => plan(node), settled);
      say(`${node}: a second plan needs no operation`);
    };

    /** `node apply --yes`, checked to end with every operation completed. */
    const applied = async (node: NodeName) => {
      const ran = await hubCommand(['node', 'apply', node, '--yes']);
      expect(ran.code, `${ran.stdout}\n${ran.stderr}`).toBe(0);
      const result = parsed(applyResultSchema, ran);
      expect(result.outcome, ran.stdout).toBe('ended');
      const operations = result.run?.operations ?? [];
      say(
        `${node}: node apply ended: ${operations.map(({ detail, id, status }) => `${id} ${status} (${detail ?? ''})`).join(', ')}`,
      );
      expect(
        operations.filter(({ status }) => status !== 'completed'),
        ran.stdout,
      ).toEqual([]);
      return operations;
    };

    /** The CLI's `state` on the guest, as the Node's operator reads it. */
    const state = async (node: NodeName): Promise<StateAnswer> => {
      const ran = await guest.run(`HOME="$PWD/${homeOf(node)}" ./handspike state --format json`);
      expect(ran.code, ran.stderr).toBe(0);
      return parsed(stateAnswerSchema, ran);
    };
    const untilState = (node: NodeName, what: string, holds: (state: StateAnswer) => boolean) =>
      until(`${node}'s state ${what}`, () => state(node), holds);

    /** A text file in the Node's home, or null when it is not there. */
    const homeText = async (node: NodeName, path: string): Promise<string | null> => {
      const bytes = await guest.bytes(`${homeOf(node)}/${path}`);
      return bytes === null ? null : new TextDecoder().decode(bytes);
    };
    /** Runs the Node's own mise offline from the root folder with its home, as Handspike does. */
    const mise = (node: NodeName, args: string) =>
      guest.run(
        `h="$PWD/${homeOf(node)}"; cd / && env -i HOME="$h" PATH=/usr/bin:/bin MISE_OFFLINE=1 "$h/.local/bin/mise" ${args}`,
      );
    /** The installed versions of each tool the Node's mise lists. */
    const installed = async (node: NodeName): Promise<Record<string, string[]>> => {
      const listed = parsed(installedSchema, await mise(node, 'ls --installed --json'));
      return Object.fromEntries(
        Object.entries(listed).map(([name, entries]) => [
          name,
          entries.filter((entry) => entry.installed).map((entry) => entry.version),
        ]),
      );
    };
    /** The size, change time, inode and SHA-256 of the Node's `~/.local/bin/mise`. */
    const launcher = async (node: NodeName) => {
      const path = `${homeOf(node)}/.local/bin/mise`;
      const ran = await guest.run(
        `ls -lin ${path} && { sha256sum ${path} 2>/dev/null || shasum -a 256 ${path}; }`,
      );
      expect(ran.code, ran.stderr).toBe(0);
      return ran.stdout.trim();
    };
    const sudo = async (command: string) => {
      const password = (await Bun.file(machine.passwordFile).text()).trim();
      return guest.run(command, new Blob([`${password}\n`]), false);
    };

    const startAgent = (node: NodeName) => {
      agents.set(
        node,
        guest.leave(
          `HOME="$PWD/${homeOf(node)}" exec ./handspike-agent serve --listen 127.0.0.1:0 --state "$PWD/${stateOf(node)}" --check-in-interval ${String(checkInSeconds)}`,
        ),
      );
    };

    /** Pairs `node` by approval, as pairing.rig.test.ts proves it, and starts its Agent. */
    const pairAndServe = async (node: NodeName, origin: string) => {
      const pair = (extra: string) =>
        guest.run(
          `HOME="$PWD/${homeOf(node)}" ./handspike-agent pair --hub ${shellWord(origin)} --node ${node} --state "$PWD/${stateOf(node)}"${extra}`,
        );
      const asked = await pair(' --no-wait');
      expect(asked.code, asked.stderr).toBe(0);
      const { code } = z.object({ code: z.string() }).parse(JSON.parse(asked.stdout));
      const approved = await hubCommand(['node', 'approve', node, '--code', code]);
      expect(approved.code, approved.stderr).toBe(0);
      const finished = await pair('');
      expect(finished.code, finished.stderr).toBe(0);
      startAgent(node);
    };

    beforeAll(async () => {
      const found = await rigStatus({
        stateDir: process.env.HANDSPIKE_RIG_STATE ?? '.scratch/test-rig',
      });
      const ofKind = found?.machines.find((each) => each.kind === kind);
      if (found === null || ofKind === undefined) {
        throw new Error(`Start the rig's ${kind} test machine from the repository root.`);
      }
      rig = found;
      machine = ofKind;
      mkdirSync(scratchRoot, { recursive: true });
      // A short name: the Hub's local socket sits under it, and a Unix socket's path is short.
      scratch = mkdtempSync(join(scratchRoot, `mise-${kind}-`));
      database = join(scratch, 'hub', 'hub.db');
      checkout = join(scratch, 'fleet');
      for (const node of [fresh, adopted]) {
        writeIn(checkout, `fleet/hosts/${node}.yaml`, hostFile(node, machine));
        declare(node, []);
      }
      const address = gatewayOf(machine);
      const serving = hubServing(database, address, onEnd);
      await serving.start(['bun', hubMain], ['--fleet', checkout]);
      relay = await relayTo(address, serving.port, onEnd);

      guest = guestOf(machine, rig.knownHostsFile, guestFolder, onEnd);
      expect((await guest.reset()).code).toBe(0);

      // No mise in a folder outside the Nodes' homes. The macOS base image has Homebrew's mise,
      // which this disposable guest moves aside for the test and puts back after it.
      if (kind === 'macos') {
        const aside = await sudo(
          'if [ -e /opt/homebrew/bin/mise ]; then sudo -S -p "" mv /opt/homebrew/bin/mise /opt/homebrew/bin/mise.rig-aside && echo moved; fi',
        );
        expect(aside.code, aside.stderr).toBe(0);
        movedAside = aside.stdout.includes('moved');
      }
      const elsewhere = await guest.run(
        'for p in /opt/homebrew/bin/mise /usr/local/bin/mise /home/linuxbrew/.linuxbrew/bin/mise /usr/bin/mise; do [ -e "$p" ] && echo "$p"; done; command -v mise; true',
      );
      expect(elsewhere.stdout.trim()).toBe('');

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
      expect((await guest.run('mkdir home-a home-b')).code).toBe(0);

      // node-b's mise, installed before the Hub plans, outside Handspike, with the same pinned
      // installer and its digest checked first.
      const fetched = await guest.run(
        `curl --fail --silent --show-error --location --proto =https --output install.sh ${shellWord(miseInstaller.url)} && { sha256sum install.sh 2>/dev/null || shasum -a 256 install.sh; }`,
      );
      expect(fetched.code, fetched.stderr).toBe(0);
      expect(fetched.stdout.split(' ')[0]).toBe(miseInstaller.sha256);
      const preinstalled = await guest.run(
        `env -i HOME="$PWD/home-b" PATH=/usr/bin:/bin:/usr/sbin:/sbin MISE_INSTALL_PATH="$PWD/home-b/.local/bin/mise" MISE_VERSION=${miseInstaller.version} /bin/sh install.sh && rm install.sh`,
      );
      expect(preinstalled.code, preinstalled.stderr).toBe(0);

      for (const node of [fresh, adopted]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one pairing at a time.
        await pairAndServe(node, relay.origin);
      }
      for (const node of [fresh, adopted]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one Node at a time.
        await until(`node list shows ${node} ready`, listedState, (rows) =>
          rows.some((row) => row.node === node && row.state === 'ready'),
        );
        // oxlint-disable-next-line eslint/no-await-in-loop -- one refresh at a time.
        const refreshed = await hubCommand(['node', 'inventory', node, '--refresh']);
        expect(refreshed.code, refreshed.stderr).toBe(0);
      }
    });

    afterEach(({ task }) => {
      if (task.result?.state === 'fail') {
        for (const [node, agent] of agents) {
          say(`${node}'s Agent said:\n${agent.output().slice(-6000)}`);
        }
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
          if (movedAside) {
            await sudo(
              'if [ ! -e /opt/homebrew/bin/mise ]; then sudo -S -p "" mv /opt/homebrew/bin/mise.rig-aside /opt/homebrew/bin/mise; fi',
            );
          }
          await guest.remove();
        }
      } finally {
        if (scratch !== '') {
          rmSync(scratch, { force: true, recursive: true });
        }
      }
    });

    // Use the second paired account's independent state folder and the base image's own keg.
    test.runIf(kind === 'macos' && process.env.HANDSPIKE_AUTO_RIG === '1')(
      'automatic Homebrew upgrades while disconnected',
      async () => {
        const channel = 'python@3.14';
        const policy = 'packages.updates:policy';
        const file = `layers/host-${fresh}/packages.yaml`;
        const recipe = `inventory: false\nitems: [{manager: brew, name: ${channel}, version: latest, autoUpdate: true}]\n`;
        writeIn(
          checkout,
          `fleet/hosts/${fresh}.yaml`,
          `${hostFile(fresh, machine)}packageUpdateInterval: 15\n`,
        );
        writeIn(checkout, file, recipe);
        const planned = await untilPlan(fresh, 'holds the channel for write access', (seen) =>
          seen.held.some(
            (h) =>
              h.reason.kind === 'requires-held' &&
              h.reason.operation === 'packages:brew:write-access',
          ),
        );
        expect(operationsOf(planned)).toEqual([policy]);
        const channelOf = (seen: StateAnswer) =>
          seen.packages?.rows.find((r) => r.name === channel);
        const first = channelOf(await state(fresh));
        expect(first?.candidate).toMatch(/^3\.14\./u);
        const grant = await hubCommand(['node', 'apply', fresh, '--yes']);
        expect(parsed(applyResultSchema, grant).run?.operations, grant.stdout).toMatchObject([
          { id: policy, status: 'completed' },
        ]);
        relay.hold(true);
        try {
          const access = await sudo('sudo -S -p "" chmod -R g+rwX /opt/homebrew');
          expect(access.code, access.stderr).toBe(0);
          const after = await until(
            'the disconnected Agent upgrades the named channel',
            () => guest.run('/opt/homebrew/bin/brew list --versions python@3.14'),
            (ran) => ran.stdout.split(/\s+/u).includes(first!.candidate!),
            6 * minute,
          );
          say(`disconnected Homebrew ${first?.versions.join(', ')} -> ${after.stdout.trim()}`);
        } finally {
          relay.hold(false);
        }
        await until('reconnection', listedState, (rows) =>
          rows.some((row) => row.node === fresh && row.state === 'ready'),
        );
        await untilSettled(fresh);
        const activity = parsed(
          z.array(z.looseObject({ event: z.string(), occurredAt: z.string(), source: z.string() })),
          await hubCommand(['node', 'activity', fresh]),
        ).filter((row) => row.source === 'agent');
        say(`activity ${JSON.stringify(activity)}`);
        const attempts = activity.filter((e) => e.event === 'started' || e.event === 'completed');
        expect(attempts).toMatchObject([
          { candidate: first?.candidate, event: 'started', from: first?.versions },
          { event: 'completed', to: expect.arrayContaining([first?.candidate]) },
        ]);
        const verified = await untilState(
          fresh,
          'fresh drift after the Homebrew upgrade',
          (s) => s.drift !== undefined && s.drift.checkedAt >= attempts[1]!.occurredAt,
        );
        expect(verified.drift?.things).toEqual([]);
        say(
          `after reconnect ${JSON.stringify(channelOf(verified))}, drift ${JSON.stringify(verified.drift)}`,
        );
        writeIn(checkout, file, 'inventory: false\nitems: []\n');
        await untilPlans(fresh, 'withdraws the declaration', [
          policy,
          `packages.item:brew:formula:${channel}`,
        ]);
        await applied(fresh);
        await untilSettled(fresh);
      },
    );

    test.runIf(process.env.HANDSPIKE_AUTO_RIG === '1')(
      'automatic mise upgrades while disconnected',
      async () => {
        const file = `layers/host-${adopted}/packages.yaml`;
        const policy = 'packages.updates:policy';
        const configure = (version: string, automatic: boolean) =>
          writeIn(
            checkout,
            file,
            `inventory: false\nmise: {minimumReleaseAge: "100y"}\nitems: [{manager: mise, name: jq, version: "${version}", autoUpdate: ${automatic}, options: {minimumReleaseAge: "0s"}}]\n`,
          );
        configure('1.7', false);
        await untilPlans(adopted, 'tracks jq 1.7', [itemOf('jq')]);
        await applied(adopted);
        await untilSettled(adopted);
        expect((await installed(adopted)).jq).toEqual(['1.7.1']);
        const writable = async (mode: string) => {
          const ran = await guest.run(`chmod ${mode} ${homeOf(adopted)}/.config/mise/conf.d`);
          expect(ran.code, ran.stderr).toBe(0);
        };
        await writable('u-w');
        writeIn(
          checkout,
          `fleet/hosts/${adopted}.yaml`,
          `${hostFile(adopted, machine)}packageUpdateInterval: 15\n`,
        );
        configure('>=1.7 <1.8.2', true);
        const canApprove = await untilPlan(
          adopted,
          'can approve a policy for a held tool',
          (seen) =>
            operationsOf(seen).includes(policy) &&
            seen.held.some(
              (h) =>
                h.reason.kind === 'requires-held' &&
                h.reason.operation === 'packages:mise:write-access',
            ),
        );
        expect(operationsOf(canApprove)).toEqual([policy]);
        const grant = await hubCommand(['node', 'apply', adopted, '--yes']);
        expect(parsed(applyResultSchema, grant).run?.operations, grant.stdout).toMatchObject([
          { id: policy, status: 'completed' },
        ]);
        const audit = async () =>
          parsed(
            z.array(
              z.looseObject({ event: z.string(), occurredAt: z.string(), source: z.string() }),
            ),
            await hubCommand(['node', 'activity', adopted]),
          ).filter((row) => row.source === 'agent');
        relay.hold(true);
        try {
          await writable('u+w');
          const tools = await until(
            'the disconnected Agent upgrades jq',
            () => installed(adopted),
            (entries) => entries.jq?.includes('1.8.1') === true,
          );
          say(`disconnected jq: ${JSON.stringify(tools)}`);
          expect(tools.jq).not.toContain('1.8.2');
          expect((await audit()).some((entry) => entry.event === 'completed')).toBe(false);
        } finally {
          relay.hold(false);
        }
        await until('reconnection', listedState, (rows) =>
          rows.some((row) => row.node === adopted && row.state === 'ready'),
        );
        await untilSettled(adopted);
        const events = await until('the completion reaches the Hub', audit, (rows) =>
          rows.some((row) => row.event === 'completed'),
        );
        const attempts = events.filter(
          (entry) => entry.event === 'started' || entry.event === 'completed',
        );
        say(`activity ${JSON.stringify(events)}`);
        expect(attempts).toMatchObject([
          { candidate: '1.8.1', event: 'started', from: ['1.7.1'] },
          { event: 'completed', to: expect.arrayContaining(['1.8.1']) },
        ]);
        const verified = await untilState(
          adopted,
          'fresh local drift check',
          (s) => s.drift !== undefined && s.drift.checkedAt >= attempts[1]!.occurredAt,
        );
        expect(verified.drift?.things).toEqual([]);
        say(
          `after reconnect ${JSON.stringify(rowOf(verified, 'jq'))}, drift ${JSON.stringify(verified.drift)}`,
        );
        expect(await homeText(adopted, handspikeToml)).toMatch(/^jq = "1\.8\.1"$/mu);
        configure('>=1.7 <1.8.2', false);
        expect((await applied(adopted)).map((op) => op.id)).toEqual([policy]);
        await untilSettled(adopted);
      },
    );

    test('fresh setup installs mise without sudo before the items', async () => {
      declare(fresh, [{ name: 'jq', version: '1.7' }, { name: 'just' }]);
      const planned = await untilPlans(fresh, 'plans the setup step and the items', [
        setupStep,
        itemOf('jq'),
        itemOf('just'),
      ]);
      say(`node-a plan: ${operationsOf(planned).join(', ')}`);
      expect(planned.held).toEqual([]);
      expect(planned.sudo).not.toBe(true);
      const step = planned.run.find(({ operation }) => operation.id === setupStep);
      expect(step?.elevation).toBe('user');
      expect(step?.needsSudo).toBeUndefined();
      // The setup step comes before the items, and each item waits for it.
      expect(operationsOf(planned).indexOf(setupStep)).toBe(0);
      for (const name of ['jq', 'just']) {
        const item = planned.run.find(({ operation }) => operation.id === itemOf(name));
        expect(item?.operation.requires).toContain(setupStep);
      }

      const operations = await applied(fresh);
      expect(operations.map(({ id }) => id)).toEqual(operationsOf(planned));
      const version = await mise(fresh, '--version');
      expect(version.code, version.stderr).toBe(0);
      say(`node-a ~/.local/bin/mise --version: ${version.stdout.trim()}`);
      expect(version.stdout).toContain(miseInstaller.version.slice(1));
      // Installed by the managed account, in its home, with no sudo.
      const owner = await guest.run(`ls -ln home-a/.local/bin/mise | awk '{print $3}'; id -u`);
      const [fileOwner, account] = owner.stdout.trim().split('\n');
      expect(fileOwner).toBe(account);
      const tools = await installed(fresh);
      say(`node-a installed: ${JSON.stringify(tools)}`);
      expect(tools.jq).toHaveLength(1);
      expect(tools.just).toHaveLength(1);
    });

    test('a short selector follows the newest patch and stays in handspike.toml', async () => {
      const written = await homeText(fresh, handspikeToml);
      say(`node-a handspike.toml:\n${written ?? '(none)'}`);
      expect(written).toMatch(/^jq = "1\.7"$/mu);
      expect(written).toMatch(/^just = "latest"$/mu);
      const tools = await installed(fresh);
      expect(tools.jq?.[0]).toMatch(/^1\.7(\.|$)/u);
      expect(await homeText(fresh, configToml)).toBeNull();
      await untilSettled(fresh);

      const reported = await untilState(fresh, 'reports the declared tools', (seen) =>
        ['jq', 'just'].every((name) => rowOf(seen, name)?.declared === true),
      );
      for (const name of ['jq', 'just']) {
        const row = rowOf(reported, name);
        say(`node-a state: ${JSON.stringify(row)}`);
        expect(row).toMatchObject({
          declared: true,
          installedByHandspike: true,
          reason: 'direct',
          versions: tools[name],
        });
      }
    });

    test('an existing mise in a known folder is used in place', async () => {
      const before = await launcher(adopted);
      declare(adopted, [{ name: 'jq', version: '1.7' }]);
      const planned = await untilPlans(adopted, 'plans the item', [itemOf('jq')]);
      say(`node-b plan: ${operationsOf(planned).join(', ')}`);
      expect(operationsOf(planned)).toEqual([itemOf('jq')]);
      expect(planned.held).toEqual([]);
      await applied(adopted);
      expect(await launcher(adopted)).toBe(before);
      say(`node-b ~/.local/bin/mise unchanged: ${before.split('\n')[0] ?? ''}`);
      const tools = await installed(adopted);
      expect(tools.jq?.[0]).toMatch(/^1\.7(\.|$)/u);
      expect(await homeText(adopted, handspikeToml)).toMatch(/^jq = "1\.7"$/mu);
      await untilSettled(adopted);
    });

    test('an inherited release age holds the next patch and a per-tool waiver still obeys the range', async () => {
      const range = '>=1.7 <1.8.2';
      const write = (waive: boolean) =>
        writeIn(
          checkout,
          `layers/host-${adopted}/packages.yaml`,
          `mise: {minimumReleaseAge: "100y"}\nitems:\n  - manager: mise\n    name: jq\n    version: "${range}"\n${waive ? '    options: {minimumReleaseAge: "0s"}\n' : ''}`,
        );
      write(false);
      const held = await untilState(adopted, 'reports the age hold', (seen) => {
        const update = rowOf(seen, 'jq')?.update;
        return update?.status === 'held' && update.reason.includes('100y');
      });
      say(`age hold: ${JSON.stringify(rowOf(held, 'jq'))}`);
      expect((await installed(adopted)).jq).toEqual(['1.7.1']);
      write(true);
      await untilPlans(adopted, 'plans the in-range release', [itemOf('jq')]);
      await applied(adopted);
      await untilSettled(adopted);
      expect(await homeText(adopted, handspikeToml)).toMatch(/^jq = "1\.8\.1"$/mu);
      const tools = await installed(adopted);
      say(`after waiver within ${range}: ${JSON.stringify(tools)}`);
      expect(tools.jq).toContain('1.8.1');
      expect(tools.jq).not.toContain('1.8.2');
    });

    test('latest upgrades a tool when mise reports an update', async () => {
      const pinned = (await installed(fresh)).jq ?? [];
      // An omitted version takes the installed jq under management at its version: the entry
      // reads `latest`, and the pinned version stays the one installed.
      declare(fresh, [{ name: 'jq' }, { name: 'just' }]);
      await untilPlans(fresh, 'plans jq again', [itemOf('jq')]);
      await applied(fresh);
      expect(await homeText(fresh, handspikeToml)).toMatch(/^jq = "latest"$/mu);
      expect((await installed(fresh)).jq).toEqual(pinned);
      await untilSettled(fresh);
      const outdated = await untilState(fresh, 'reports jq outdated', (seen) =>
        Boolean(rowOf(seen, 'jq')?.outdated),
      );
      say(`node-a state before the upgrade: ${JSON.stringify(rowOf(outdated, 'jq'))}`);

      declare(fresh, [{ name: 'jq', version: 'latest' }, { name: 'just' }]);
      const planned = await untilPlans(fresh, 'plans the upgrade', [itemOf('jq')]);
      say(`node-a plan: ${planned.run.map(({ description }) => description).join('; ')}`);
      await applied(fresh);
      const upgraded = (await installed(fresh)).jq ?? [];
      say(`node-a jq after the upgrade: ${upgraded.join(', ')} (was ${pinned.join(', ')})`);
      expect(upgraded.some((version) => !pinned.includes(version))).toBe(true);
      expect(await homeText(fresh, handspikeToml)).toMatch(/^jq = "latest"$/mu);
      await untilSettled(fresh);
      const current = await untilState(
        fresh,
        'reports jq current',
        (seen) => rowOf(seen, 'jq')?.outdated === false,
      );
      expect(rowOf(current, 'jq')?.versions).toEqual(upgraded);
    });

    test('a tool config.toml asks for is held, and config.toml is left alone', async () => {
      const text = '[tools]\njq = "1.7"\n';
      const wrote = await guest.run(
        `mkdir -p home-a/.config/mise && cat > home-a/${configToml}`,
        new Blob([text]),
      );
      expect(wrote.code, wrote.stderr).toBe(0);
      const planned = await untilPlan(fresh, 'holds jq', (seen) =>
        seen.held.some(({ id }) => id === itemOf('jq')),
      );
      const hold = planned.held.find(({ id }) => id === itemOf('jq'));
      say(`node-a hold: ${JSON.stringify(hold)}`);
      expect(JSON.stringify(hold)).toContain('~/.config/mise/config.toml');
      expect(operationsOf(planned)).not.toContain(itemOf('jq'));

      const ran = await hubCommand(['node', 'apply', fresh, '--yes']);
      const result = parsed(applyResultSchema, ran);
      say(`node-a node apply while held: ${result.outcome}, exit ${String(ran.code)}`);
      expect(['held', 'nothing-to-do']).toContain(result.outcome);
      expect(result.run?.operations.map(({ id }) => id) ?? []).not.toContain(itemOf('jq'));
      expect(await homeText(fresh, configToml)).toBe(text);

      // The operator settles it by changing config.toml; here, by removing it.
      expect((await guest.run(`rm home-a/${configToml}`)).code).toBe(0);
      await untilSettled(fresh);
    });

    test('a withdrawn declaration retires its check and leaves the tool', async () => {
      const before = (await installed(fresh)).jq ?? [];
      declare(fresh, [{ name: 'just' }]);
      const planned = await untilPlans(fresh, 'retires jq', [itemOf('jq')]);
      say(`node-a plan: ${planned.run.map(({ description }) => description).join('; ')}`);
      await applied(fresh);
      expect(await homeText(fresh, handspikeToml)).toMatch(/^jq = "latest"$/mu);
      expect((await installed(fresh)).jq).toEqual(before);
      await untilSettled(fresh);
      const reported = await untilState(
        fresh,
        'reports jq undeclared',
        (seen) => rowOf(seen, 'jq')?.declared === false,
      );
      say(`node-a state after the withdrawal: ${JSON.stringify(rowOf(reported, 'jq'))}`);
      expect(rowOf(reported, 'jq')?.versions).toEqual(before);
    });

    test('state: absent removes the entry and the versions nothing else needs', async () => {
      declare(fresh, [{ name: 'just', state: 'absent' }]);
      await untilPlans(fresh, 'removes just', [itemOf('just')]);
      await applied(fresh);
      const written = await homeText(fresh, handspikeToml);
      say(`node-a handspike.toml after the absence:\n${written ?? '(none)'}`);
      expect(written).not.toMatch(/^just\b/mu);
      expect(written).toMatch(/^jq = "latest"$/mu);
      const tools = await installed(fresh);
      say(`node-a installed after the absence: ${JSON.stringify(tools)}`);
      expect(tools.just ?? []).toEqual([]);
      await untilSettled(fresh);
    });

    test('handspike state reports the mise rows', async () => {
      const reported = await untilState(fresh, 'drops just', (seen) => !rowOf(seen, 'just'));
      expect(reported.packages?.mise).toMatchObject({ installed: true, writable: true });
      expect(rowOf(reported, 'jq')).toMatchObject({
        declared: false,
        outdated: false,
        reason: 'direct',
      });
      const shown = await guest.run(`HOME="$PWD/home-a" ./handspike state`);
      expect(shown.code, shown.stderr).toBe(0);
      const lines = `${shown.stdout}\n${shown.stderr}`
        .split('\n')
        .filter((line) => line.trimStart().startsWith('mise '));
      say(`node-a handspike state:\n${lines.join('\n')}`);
      expect(lines.some((line) => /mise jq [^()]+ \(undeclared, direct/u.test(line))).toBe(true);
      const adoptedState = await state(adopted);
      say(`node-b state: ${JSON.stringify(rowOf(adoptedState, 'jq'))}`);
      expect(rowOf(adoptedState, 'jq')).toMatchObject({ declared: true, reason: 'direct' });
    });
  });
}
