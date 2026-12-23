import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';
import { z } from 'zod';

import { status } from './index.js';
import type { Machine } from './index.js';
import { pairAndServe, serveAgent, uploadPrograms } from './nodes.js';
import { gatewayOf, guestOf, hubMain, hubServing, relayTo, runOnMac } from './shipped.js';
import type { CommandResult, GuestProgram, OnEnd } from './shipped.js';

// A procedure's rollback across two real Nodes with the shipped programs: the Hub's `serve` and its
// `procedure` commands on the Mac, and the Agents on a Debian and a macOS guest. The procedure has a
// rollout stage between two stages with steps, and its last stage works on both Nodes. Files that the
// test makes on a guest have a step or a down fail or wait there.

const say = (line: string) => {
  console.info(`[rollback] ${line}`);
};
const success = (result: CommandResult) => {
  expect(result.code, `${result.stderr} ${result.stdout}`).toBe(0);
  return result.stdout;
};
const nodes = [
  { kind: 'linux', name: 'node-a', os: 'debian', tag: 'server' },
  { kind: 'macos', name: 'node-b', os: 'darwin', tag: 'client' },
] as const;
type NodeName = (typeof nodes)[number]['name'];
const wait = { interval: 1000, timeout: 120000 };
const input = ['--with', 'version=1.0'];

const procedure = `inputs: [version]
stages:
  - name: server
    on: {node: node-a}
    steps:
      - name: install
        inputs: {VERSION: "\${version}"}
        check: |
          test -f version || exit 1
          test "$(cat version)" = "$VERSION" || exit 2
        apply: printf '%s' "$VERSION" > version
        down: |
          test ! -f stuck || exit 7
          echo install >> downs
          rm version
      - name: open
        apply: touch opened
        down: |
          echo open >> downs
          rm opened
  - name: config
    on: {tag: client}
    rollout: [{use: service}]
  - name: clients
    on: {tag: all}
    steps:
      - name: stop
        apply: touch stopped
        down: |
          echo stop >> downs
          rm stopped
      - name: update
        apply: |
          touch updated
          if test -f hang; then
            touch working
            until test -f release; do sleep 1; done
          fi
          test ! -f broken || exit 7
        down: |
          if test -f hold; then
            touch holding
            until test -f go; do sleep 1; done
          fi
          echo update >> downs
          rm updated
`;

const planSchema = z.object({ digest: z.string(), warnings: z.array(z.string()) });
const rollbackPlanSchema = planSchema.extend({
  stages: z.array(
    z.object({
      name: z.string(),
      nodes: z.array(
        z.object({ downs: z.array(z.object({ name: z.string() })), node: z.string() }),
      ),
    }),
  ),
});
const statusSchema = z.object({
  rollback: z
    .object({
      stages: z.array(z.object({ name: z.string(), state: z.string() })),
      state: z.string(),
    })
    .optional(),
  state: z.string(),
});
const activitySchema = z.array(z.looseObject({ recordedAt: z.string(), subject: z.string() }));

test.runIf(process.env.HANDSPIKE_RIG === '1')(
  'a failed procedure rolls back in reverse on two Nodes, and procedure rollback finishes an attempt after an interruption, a failed down and a Hub restart',
  async () => {
    const rig = await status({ stateDir: process.env.HANDSPIKE_RIG_STATE ?? '.scratch/test-rig' });
    const machines = nodes.map(({ kind }) => rig?.machines.find((m) => m.kind === kind));
    if (!rig || machines.some((m) => m === undefined)) {
      throw new Error('Start the linux and macos guests first');
    }
    const ends: Parameters<OnEnd>[0][] = [];
    const onEnd: OnEnd = (stop) => {
      ends.push(stop);
    };
    onTestFinished(async () => {
      for (const end of ends.toReversed()) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- stop guest programs before the Hub.
        await end();
      }
    }, 120000);
    const scratch = makeScratchDirectory('rollback-rig');
    const database = join(scratch, 'hub', 'hub.db');
    const checkout = join(scratch, 'fleet');
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(checkout, path)), { recursive: true });
      writeFileSync(join(checkout, path), text);
    };
    for (const { name, os, tag } of nodes) {
      write(
        `fleet/hosts/${name}.yaml`,
        `name: ${name}\nos: ${os}\ncheckInInterval: 10\ntags: [${tag}, all]\n`,
      );
    }
    write('layers/base/packages.yaml', 'inventory: false\nitems: []\n');
    write('fleet/procedures/update.yaml', procedure);
    write(
      'layers/base/recipes.yaml',
      'recipes: {service: {files: {"~/service.conf": {content: one}}}}\n',
    );
    write('layers/tag-client/recipes.yaml', 'use: {service: {recipe: service}}\n');

    const guests = await Promise.all(
      nodes.map(async (node, index) => {
        const machine = machines[index] as Machine;
        const guest = guestOf(machine, rig.knownHostsFile, 'handspike-rollback', onEnd);
        success(await guest.reset());
        onEnd(async () => {
          await guest.remove();
        });
        success(await guest.run('mkdir home'));
        return { guest, machine, name: node.name };
      }),
    );
    for (const { guest, machine } of guests) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one build at a time.
      await uploadPrograms(guest, machine, scratch);
    }
    const on = (name: NodeName) => guests.find((g) => g.name === name)!.guest;
    const file = async (name: NodeName, path: string) =>
      (await on(name).run(`cat home/${path} 2>/dev/null`)).stdout;

    const hub = (...args: string[]) => runOnMac(['bun', hubMain, ...args, '--database', database]);
    const address = gatewayOf(guests[0]!.machine);
    const serving = hubServing(database, address, onEnd);
    let served = await serving.start(['bun', hubMain], ['--fleet', checkout]);
    const agents = new Map<NodeName, GuestProgram>();
    for (const { guest, name } of guests) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one relay and pairing at a time.
      const relay = await relayTo(address, serving.port, onEnd);
      agents.set(
        name,
        // oxlint-disable-next-line eslint/no-await-in-loop -- one pairing at a time.
        await pairAndServe(guest, relay.origin, name, (code) =>
          hub('node', 'approve', name, '--code', code),
        ),
      );
    }

    /** The plan's warnings but the standing one, that a rollback leaves what the rollout released. */
    const plan = async (...more: string[]) => {
      const { digest, warnings } = planSchema.parse(
        JSON.parse(
          success(await hub('procedure', 'plan', 'update', ...input, '--fleet', checkout, ...more)),
        ),
      );
      return {
        digest,
        warnings: warnings.filter((each) => !each.startsWith('A rollback does not take back')),
      };
    };
    const run = (digest: string, ...more: string[]) =>
      hub('procedure', 'run', 'update', ...input, '--digest', digest, ...more);
    const planBack = async () =>
      rollbackPlanSchema.parse(
        JSON.parse(
          success(await hub('procedure', 'plan', 'update', '--rollback', '--fleet', checkout)),
        ),
      );
    const rollBack = (digest: string) => hub('procedure', 'rollback', 'update', '--digest', digest);
    const latest = async () =>
      statusSchema.parse(JSON.parse(success(await hub('procedure', 'status', 'update'))));
    const ready = async (...more: string[]) =>
      expect.poll(async () => (await plan(...more)).warnings, wait).toEqual([]);
    const made = async (name: NodeName, path: string) =>
      expect.poll(async () => (await on(name).run(`test -f home/${path}`)).code, wait).toBe(0);
    /** What the applies made that is still on the Node. */
    const left = async (name: NodeName) =>
      (
        await on(name).run(
          'cd home && for each in version opened stopped updated; do test ! -f "$each" || echo "$each"; done',
        )
      ).stdout
        .split('\n')
        .filter((line) => line !== '');
    const forgetDowns = async () => {
      for (const { guest } of guests) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one guest at a time.
        success(await guest.run('rm -f home/downs'));
      }
    };
    const allOnA = ['version', 'opened', 'stopped', 'updated'];
    const allOnB = ['stopped', 'updated'];
    const expectRolledBack = async () => {
      expect(await left('node-a')).toEqual([]);
      expect(await left('node-b')).toEqual([]);
      expect(await file('node-a', 'downs')).toBe('update\nstop\nopen\ninstall\n');
      expect(await file('node-b', 'downs')).toBe('update\nstop\n');
      expect((await latest()).rollback).toEqual({
        stages: [
          { name: 'clients', state: 'completed' },
          { name: 'config', state: 'delivered' },
          { name: 'server', state: 'completed' },
        ],
        state: 'completed',
      });
    };
    const runToTheEnd = async () => {
      await forgetDowns();
      await ready();
      success(await run((await plan()).digest));
      expect(await left('node-a')).toEqual(allOnA);
      expect(await left('node-b')).toEqual(allOnB);
    };

    // The last stage fails on node-b, and everything but the rollout is taken back.
    await ready();
    success(await on('node-b').run('touch home/broken'));
    const failed = await run((await plan()).digest);
    expect(failed.code, failed.stderr).toBe(65);
    expect(failed.stderr).toContain('update (action): failed, apply exited 7');
    expect(failed.stderr).toContain('Stage config: delivered, not rolled back');
    expect(failed.stderr).toContain('update stopped and was rolled back.');
    await expectRolledBack();
    expect(await file('node-b', 'service.conf')).toBe('one');
    const activity = async (name: NodeName, stage: string) =>
      activitySchema
        .parse(JSON.parse(success(await hub('node', 'activity', name))))
        .filter(({ subject }) => subject.startsWith(`procedures.down:update.${stage}.`))
        .map(({ recordedAt }) => recordedAt);
    const inClients = [
      ...(await activity('node-a', 'clients')),
      ...(await activity('node-b', 'clients')),
    ].toSorted();
    const inServer = (await activity('node-a', 'server')).toSorted();
    expect(inClients.at(-1)! <= inServer[0]!).toBe(true);
    say(`clients rolled back by ${inClients.at(-1)!}, server from ${inServer[0]!}`);

    // An Agent that dies during an action leaves its outcome unknown, which rolls nothing back.
    success(await on('node-b').run('rm home/broken && touch home/hang'));
    await forgetDowns();
    await ready();
    const interrupted = run((await plan()).digest);
    await made('node-b', 'working');
    // A stop lets the step finish, so only a kill interrupts it. The step's own Bash lives on.
    success(
      await on('node-b').run(
        `pid=$(ps -axo pid=,command= | awk '$2 == "./handspike-agent" {print $1}'); test -n "$pid" && kill -9 $pid`,
      ),
    );
    await agents.get('node-b')!.stop();
    success(await on('node-b').run('rm home/hang && touch home/release'));
    agents.set('node-b', serveAgent(on('node-b')));
    const stopped = await interrupted;
    expect(stopped.code, stopped.stderr).toBe(65);
    expect(stopped.stderr).toContain(
      'the outcome of action update on node-b is unknown: The Agent stopped',
    );
    expect(stopped.stderr).not.toContain('Rolling back.');
    expect((await latest()).rollback).toBeUndefined();
    expect(await left('node-a')).toEqual(allOnA);
    expect(await left('node-b')).toEqual(allOnB);
    say('an interrupted action stopped the run and rolled nothing back');

    await ready('--from', 'clients');
    success(await run((await plan('--from', 'clients')).digest, '--from', 'clients'));
    const whole = await planBack();
    expect(whole.stages.map(({ name }) => name)).toEqual(['clients', 'server']);
    expect(whole.warnings).toEqual([expect.stringContaining('latest run completed')]);
    success(await rollBack(whole.digest));
    await expectRolledBack();
    say('procedure rollback took back the whole attempt after a --from rerun');

    // A down that fails stops the rollback, and the next one runs only what is still in place.
    await runToTheEnd();
    success(await on('node-a').run('touch home/stuck'));
    const stuck = await rollBack((await planBack()).digest);
    expect(stuck.code, stuck.stderr).toBe(65);
    expect(stuck.stderr).toContain('the down of install failed on node-a: down exited 7');
    expect(await left('node-a')).toEqual(['version']);
    expect((await latest()).rollback?.state).toBe('stopped');
    success(await on('node-a').run('rm home/stuck'));
    const rest = await planBack();
    expect(rest.stages).toEqual([
      { name: 'server', nodes: [{ downs: [{ name: 'install' }], node: 'node-a' }] },
    ]);
    success(await rollBack(rest.digest));
    expect(await left('node-a')).toEqual([]);
    expect(await file('node-a', 'downs')).toBe('update\nstop\nopen\ninstall\n');
    expect(await file('node-b', 'downs')).toBe('update\nstop\n');
    expect((await latest()).rollback?.state).toBe('completed');
    say('a second rollback finished the first and repeated no completed down');

    // The Hub stops while a down works, and the next Hub to serve goes on with the rollback.
    await runToTheEnd();
    success(await on('node-b').run('touch home/hold'));
    const across = rollBack((await planBack()).digest);
    await made('node-b', 'holding');
    expect(await served.stop()).toBe(143);
    served = await serving.start(['bun', hubMain], ['--fleet', checkout]);
    expect((await latest()).rollback?.state).toBe('running');
    expect(await left('node-a')).toEqual(expect.arrayContaining(['version', 'opened']));
    success(await on('node-b').run('touch home/go'));
    success(await across);
    await expectRolledBack();
    say('a rollback went on across a Hub restart and ran each down once');
  },
  900000,
);
