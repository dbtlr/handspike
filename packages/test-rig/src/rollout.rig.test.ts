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

// Rollout stages across two real Nodes with the shipped programs. A listed change waits for its stage
// on both paths that could deliver it early, an operator's apply and catch-up. The procedure then
// delivers it, the server first. A Node whose Agent is off during the last stage gets the release
// when it returns, with no other command.

const say = (line: string) => {
  console.info(`[rollout] ${line}`);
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

const procedure = `stages:
  - name: server
    on: {node: node-a}
    rollout: [{use: service}]
  - name: clients
    on: {tag: client}
    rollout: [{use: service}]
`;
/** A use that places a file and a step, both holding the version. */
const service = (version: string) => `recipes:
  service:
    inputs: [version]
    files:
      "~/service.conf": {content: "\${version}"}
    steps:
      install:
        inputs: {VERSION: "\${version}"}
        check: |
          test -f installed || exit 1
          test "$(cat installed)" = "$VERSION" || exit 2
        apply: |
          date +%s >> installs
          printf '%s' "$VERSION" > installed
use:
  service: {recipe: service, with: {version: "${version}"}}
`;

const planSchema = z.object({ digest: z.string(), warnings: z.array(z.string()) });
const statusSchema = z.object({
  catchUp: z.array(z.string()),
  stages: z.array(
    z.object({
      name: z.string(),
      nodes: z.array(
        z.object({
          listed: z.array(z.object({ name: z.string(), status: z.string() })),
          node: z.string(),
          outcome: z.string(),
        }),
      ),
      state: z.string(),
    }),
  ),
  state: z.string(),
});
const listSchema = z.array(
  z.looseObject({ behind: z.boolean(), lastReportAt: z.string().nullable(), node: z.string() }),
);

test.runIf(process.env.HANDSPIKE_RIG === '1')(
  'a listed change waits for its stage on two Nodes, the procedure delivers it in order, and a Node that was off catches up alone',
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
    const scratch = makeScratchDirectory('rollout-rig');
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
    write('layers/base/recipes.yaml', service('1.0'));
    write('layers/base/files/.other', 'one');

    const guests = await Promise.all(
      nodes.map(async (node, index) => {
        const machine = machines[index] as Machine;
        const guest = guestOf(machine, rig.knownHostsFile, 'handspike-rollout', onEnd);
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
    const holds = async (name: NodeName) => [
      await file(name, 'service.conf'),
      await file(name, 'installed'),
      await file(name, '.other'),
    ];

    const hub = (...args: string[]) => runOnMac(['bun', hubMain, ...args, '--database', database]);
    const address = gatewayOf(guests[0]!.machine);
    const serving = hubServing(database, address, onEnd);
    await serving.start(['bun', hubMain], ['--fleet', checkout]);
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
    const plan = async () =>
      planSchema.parse(
        JSON.parse(success(await hub('procedure', 'plan', 'update', '--fleet', checkout))),
      );
    const latest = async () =>
      statusSchema.parse(JSON.parse(success(await hub('procedure', 'status', 'update'))));
    const nodeB = async () =>
      listSchema
        .parse(JSON.parse(success(await hub('node', 'list', '--fleet', checkout))))
        .find(({ node }) => node === 'node-b')!;
    /** Lets node-b report twice, so that whatever a report starts has started. */
    const checkInTwice = async () => {
      for (const _ of [1, 2]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one report after another.
        const since = (await nodeB()).lastReportAt ?? '';
        // oxlint-disable-next-line eslint/no-await-in-loop -- one report after another.
        await expect
          .poll(async () => ((await nodeB()).lastReportAt ?? '') > since, wait)
          .toBe(true);
      }
    };
    await expect.poll(async () => (await plan()).warnings, wait).toEqual([]);

    // An operator's apply sends the rest and holds what the stage lists.
    const applied = await hub('node', 'apply', 'node-b', '--yes');
    success(applied);
    expect(applied.stderr).toContain(
      'it waits for stage clients of procedure update to release it',
    );
    expect(await holds('node-b')).toEqual(['', '', 'one']);
    await expect.poll(async () => (await nodeB()).behind, wait).toBe(false);
    say('an apply sent the unlisted file, held the listed ones, and left node-b not behind');

    // Catch-up does the same for a Node that was away when an apply was made.
    await agents.get('node-b')!.stop('TERM');
    write('layers/base/files/.other', 'two');
    expect((await hub('node', 'apply', 'node-b', '--yes')).code).not.toBe(0);
    expect((await nodeB()).behind).toBe(true);
    agents.set('node-b', serveAgent(on('node-b')));
    await expect.poll(async () => file('node-b', '.other'), wait).toBe('two');
    await expect.poll(async () => (await nodeB()).behind, wait).toBe(false);
    expect(await holds('node-b')).toEqual(['', '', 'two']);
    say('catch-up sent the unlisted edit and held the listed ones');

    // The procedure delivers them, and only them, the server first.
    success(await hub('procedure', 'run', 'update', '--digest', (await plan()).digest));
    expect(await holds('node-a')).toEqual(['1.0', '1.0', '']);
    expect(await holds('node-b')).toEqual(['1.0', '1.0', 'two']);
    expect(await latest()).toMatchObject({
      catchUp: [],
      stages: [
        { nodes: [{ node: 'node-a', outcome: 'completed' }], state: 'completed' },
        { nodes: [{ node: 'node-b', outcome: 'completed' }], state: 'completed' },
      ],
      state: 'completed',
    });
    say('the procedure delivered both parts to both Nodes, and nothing unlisted to node-a');

    // node-b is off while the last stage runs. An edit alone reaches nobody.
    write('layers/base/recipes.yaml', service('2.0'));
    await checkInTwice();
    expect(await holds('node-b')).toEqual(['1.0', '1.0', 'two']);
    await agents.get('node-b')!.stop('TERM');
    await expect.poll(async () => (await plan()).warnings.join(' '), wait).toContain('node-b');
    const ran = await hub('procedure', 'run', 'update', '--digest', (await plan()).digest);
    success(ran);
    expect(ran.stderr).toContain('Still to catch up: node-b.');
    expect((await latest()).catchUp).toEqual(['node-b']);
    expect(await holds('node-a')).toEqual(['2.0', '2.0', '']);
    expect(await holds('node-b')).toEqual(['1.0', '1.0', 'two']);
    say('the last stage completed without node-b and named it');

    agents.set('node-b', serveAgent(on('node-b')));
    await expect.poll(async () => holds('node-b'), wait).toEqual(['2.0', '2.0', 'two']);
    await expect.poll(async () => (await latest()).catchUp, wait).toEqual([]);
    expect((await nodeB()).behind).toBe(false);
    expect((await file('node-b', 'installs')).trim().split('\n')).toHaveLength(2);
    say('node-b returned and took the release with no other command, once');
  },
  600000,
);
