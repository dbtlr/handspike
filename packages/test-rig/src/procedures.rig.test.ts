import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';
import { z } from 'zod';

import { status } from './index.js';
import type { Machine } from './index.js';
import { pairAndServe, uploadPrograms } from './nodes.js';
import { gatewayOf, guestOf, hubMain, hubServing, relayTo, runOnMac } from './shipped.js';
import type { CommandResult, OnEnd } from './shipped.js';

// A procedure across two real Nodes with the shipped programs: the Hub's `serve` and its
// `procedure` commands on the Mac, and the Agents on a Debian and a macOS guest. The first stage
// works on the Debian Node and the second on the macOS Node. A step of the first waits for a file
// the test makes, so the test restarts the Hub while the stage runs and sees that nothing of the
// second has started. A later run fails in the second stage, and `--from` finishes it.

const say = (line: string) => {
  console.info(`[procedures] ${line}`);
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
const input = (version: string) => ['--with', `version=${version}`];

const procedure = `inputs: [version]
stages:
  - name: server
    on: {node: node-a}
    steps:
      - name: backup
        outputs: [place]
        apply: |
          echo backup >> log
          touch working
          until test -f release; do sleep 1; done
          printf '%s' "$HOME/before" > "$HANDSPIKE_OUTPUTS/place"
      - name: install
        inputs: {VERSION: "\${version}", PLACE: {step: backup, output: place}}
        check: |
          test -f version || exit 1
          test "$(cat version)" = "$VERSION from $PLACE" || exit 2
        apply: |
          echo install >> log
          printf '%s' "$VERSION from $PLACE" > version
  - name: clients
    on: {tag: client}
    steps:
      - name: install
        inputs: {VERSION: "\${version}"}
        check: |
          test -f version || exit 1
          test "$(cat version)" = "$VERSION" || exit 2
        apply: |
          test ! -f broken || exit 7
          echo install >> log
          printf '%s' "$VERSION" > version
      - {name: restart, apply: echo restart >> log}
`;

const planSchema = z.object({ digest: z.string(), warnings: z.array(z.string()) });
const statusSchema = z.object({
  reason: z.string().optional(),
  stages: z.array(
    z.object({
      name: z.string(),
      nodes: z.array(
        z.object({
          node: z.string(),
          outcome: z.string(),
          run: z.string().optional(),
          steps: z.array(
            z.object({ detail: z.string().optional(), name: z.string(), status: z.string() }),
          ),
        }),
      ),
      state: z.string(),
    }),
  ),
  state: z.string(),
});
const activitySchema = z.array(
  z.looseObject({ event: z.string(), recordedAt: z.string(), subject: z.string() }),
);

test.runIf(process.env.HANDSPIKE_RIG === '1')(
  'a two-stage procedure runs in order on two Nodes across a Hub restart, stops at a failure, and --from finishes it',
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
    const scratch = makeScratchDirectory('procedures-rig');
    const database = join(scratch, 'hub', 'hub.db');
    const checkout = join(scratch, 'fleet');
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(checkout, path)), { recursive: true });
      writeFileSync(join(checkout, path), text);
    };
    for (const { name, os, tag } of nodes) {
      write(
        `fleet/hosts/${name}.yaml`,
        `name: ${name}\nos: ${os}\ncheckInInterval: 10\ntags: [${tag}]\n`,
      );
    }
    write('layers/base/packages.yaml', 'inventory: false\nitems: []\n');
    write('fleet/procedures/update.yaml', procedure);

    const guests = await Promise.all(
      nodes.map(async (node, index) => {
        const machine = machines[index] as Machine;
        const guest = guestOf(machine, rig.knownHostsFile, 'handspike-procedures', onEnd);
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
    for (const { guest, name } of guests) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one relay and pairing at a time.
      const relay = await relayTo(address, serving.port, onEnd);
      // oxlint-disable-next-line eslint/no-await-in-loop -- one pairing at a time.
      await pairAndServe(guest, relay.origin, name, (code) =>
        hub('node', 'approve', name, '--code', code),
      );
    }

    const plan = async (version: string, ...more: string[]) =>
      planSchema.parse(
        JSON.parse(
          success(
            await hub(
              'procedure',
              'plan',
              'update',
              ...input(version),
              '--fleet',
              checkout,
              ...more,
            ),
          ),
        ),
      );
    const run = (version: string, digest: string, ...more: string[]) =>
      hub('procedure', 'run', 'update', ...input(version), '--digest', digest, ...more);
    const latest = async () =>
      statusSchema.parse(JSON.parse(success(await hub('procedure', 'status', 'update'))));

    // The plan stops warning once both Nodes are Ready with an Agent that can run the steps.
    await expect.poll(async () => (await plan('1.0')).warnings, wait).toEqual([]);

    // The first stage works on node-a while the Hub stops and serves again.
    const { digest } = await plan('1.0');
    const first = run('1.0', digest);
    await expect
      .poll(async () => (await on('node-a').run('test -f home/working')).code, wait)
      .toBe(0);
    expect(await served.stop()).toBe(143);
    say('the Hub stopped while node-a worked on the first stage');
    served = await serving.start(['bun', hubMain], ['--fleet', checkout]);
    expect((await latest()).stages.map(({ state }) => state)).toEqual(['running', 'pending']);
    expect(await file('node-b', 'log')).toBe('');
    success(await on('node-a').run('touch home/release'));
    success(await first);
    expect(await file('node-a', 'log')).toBe('backup\ninstall\n');
    expect(await file('node-a', 'version')).toMatch(/^1\.0 from \/.*\/home\/before$/u);
    expect(await file('node-b', 'log')).toBe('install\nrestart\n');
    say('the run went on under its approval, sent nothing twice, and completed both stages');

    // The Hub recorded the end of node-a's stage before it recorded anything of node-b's.
    const activity = async (name: NodeName) =>
      activitySchema
        .parse(JSON.parse(success(await hub('node', 'activity', name))))
        .filter(({ subject }) => subject.startsWith('procedures.step:update.'));
    const onA = await activity('node-a');
    const onB = await activity('node-b');
    expect(onA.map(({ event, subject }) => `${event} ${subject}`)).toEqual([
      'planned procedures.step:update.server.backup',
      'planned procedures.step:update.server.install',
      'working procedures.step:update.server.backup',
      'completed procedures.step:update.server.backup',
      'working procedures.step:update.server.install',
      'completed procedures.step:update.server.install',
    ]);
    expect(onB[0]!.recordedAt > onA.at(-1)!.recordedAt).toBe(true);
    expect(JSON.stringify([onA, onB])).not.toContain('/home/before');
    say(`node-a ended ${onA.at(-1)!.recordedAt}, node-b began ${onB[0]!.recordedAt}`);

    // A step of the second stage fails, which stops the procedure.
    success(await on('node-b').run('touch home/broken'));
    const failing = await run('2.0', (await plan('2.0')).digest);
    expect(failing.code, failing.stderr).toBe(65);
    expect(failing.stderr).toContain('step install failed on node-b: apply exited 7');
    const stopped = await latest();
    expect(stopped.state).toBe('stopped');
    expect(
      stopped.stages.map(({ nodes: each, state }) => [
        state,
        each.map(({ outcome, steps }) => [outcome, steps.map((step) => step.status)]),
      ]),
    ).toEqual([
      ['completed', [['completed', ['completed', 'completed']]]],
      ['stopped', [['failed', ['failed', 'skipped']]]],
    ]);
    expect(await file('node-b', 'version')).toBe('1.0');
    say(`stopped: ${stopped.reason ?? ''}`);

    // With the cause fixed, the run starts at the stage that failed and leaves the first alone.
    success(await on('node-b').run('rm home/broken'));
    const before = await file('node-a', 'log');
    const { digest: from } = await plan('2.0', '--from', 'clients');
    success(await run('2.0', from, '--from', 'clients'));
    const finished = await latest();
    expect(finished.state).toBe('completed');
    expect(finished.stages.map(({ name }) => name)).toEqual(['clients']);
    expect(await file('node-b', 'version')).toBe('2.0');
    expect(await file('node-b', 'log')).toBe('install\nrestart\ninstall\nrestart\n');
    expect(await file('node-a', 'log')).toBe(before);
    say('--from finished the second stage, and node-a ran nothing more');

    // Nothing of a procedure is monitored: a later check-in reports no drift and runs nothing.
    success(await on('node-b').run('printf changed > home/version'));
    const heard = async () =>
      z
        .array(z.looseObject({ behind: z.boolean(), lastReportAt: z.string(), node: z.string() }))
        .parse(JSON.parse(success(await hub('node', 'list', '--fleet', checkout))))
        .find((row) => row.node === 'node-b')!;
    const since = (await heard()).lastReportAt;
    await expect.poll(async () => (await heard()).lastReportAt > since, wait).toBe(true);
    expect((await heard()).behind).toBe(false);
    expect(await file('node-b', 'version')).toBe('changed');
    say('a check-in after a change to what a step did reported and ran nothing');
  },
  600000,
);
