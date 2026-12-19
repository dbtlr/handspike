import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { planAnswerSchema, runRecordSchema } from '@handspike/api/requests.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { skillExample } from 'handspike/skills/examples.js';
import { expect, onTestFinished, test } from 'vite-plus/test';
import { z } from 'zod';

import { status } from './index.js';
import type { Machine } from './index.js';
import { installMise, pairAndServe, uploadPrograms } from './nodes.js';
import {
  gatewayOf,
  guestOf,
  hubMain,
  hubServing,
  relayTo,
  runOnMac,
  shellWord,
} from './shipped.js';
import type { CommandResult, OnEnd } from './shipped.js';
import {
  t3InstallScript,
  t3PrepareReader,
  t3ProjectsCommand,
  t3ReadyCommand,
  t3ServeCommand,
} from './t3-code.js';

// The operator bootstraps one synthetic workspace on the Hub machine with its own Git: a
// repository with a mise tool and a local record, bundled once. The same bundle is the fixture
// remote on a Debian and a macOS guest, and the fleet places the workspace on both Nodes with the
// recipe skill's worked example, through the Hub's `node plan` and `node apply`. One Node is
// offline during its apply and catches up when it reports again. Declaring the entry absent
// later removes the workspace the same way, with the same Node offline at first. Each Node runs the real T3 Code
// CLI and a headless server of its own, as `workspaces.rig.test.ts` does.

const say = (line: string) => {
  console.info(`[fleet workspaces] ${line}`);
};
const success = (result: CommandResult) => {
  expect(result.code, `${result.stderr} ${result.stdout}`).toBe(0);
  return result.stdout;
};
const example = skillExample('references/workspaces.md').files;
const nodes = [
  { kind: 'linux', name: 'node-a', os: 'debian' },
  { kind: 'macos', name: 'node-b', os: 'darwin' },
] as const;
type NodeName = (typeof nodes)[number]['name'];
const steps = ['clone', 't3', 'tools'].map((step) => `scripts.step:workspace.demo.${step}`);
// The same absolute path on both guests, outside the test folder, so one entry names it exactly.
const fixture = '/var/tmp/handspike-fleet-workspace';
const remote = `${fixture}/demo.bundle`;
const toolVersion = '4.44.3';
const t3Port = 47614;
const wait = { interval: 2000, timeout: 180000 };

const listSchema = z.array(
  z.looseObject({
    behind: z.boolean().nullish(),
    lastReportAt: z.string().nullish(),
    node: z.string(),
    state: z.string(),
  }),
);
const activitySchema = z.array(
  z.looseObject({
    event: z.string(),
    run: z.string().optional(),
    source: z.string(),
    subject: z.string(),
  }),
);
const projectsSchema = z.object({
  projects: z.array(
    z.object({
      archivedAt: z.string().nullable(),
      deletedAt: z.string().nullable(),
      id: z.string(),
      updatedAt: z.string(),
      workspaceRoot: z.string(),
    }),
  ),
});
const ended = z.object({ outcome: z.literal('ended'), run: runRecordSchema });
const entry = (demo: string) => `workspace:\n  entries:\n    demo:${demo}\n`;
// An apply that ended with the run accepted and every operation completed.
function completed(result: CommandResult) {
  const { run } = ended.parse(JSON.parse(success(result)));
  expect(run.outcome).toBe('accepted');
  expect(run.operations.filter((op) => op.status !== 'completed')).toEqual([]);
  return run;
}
/** Runs `step` for each Node in turn, so their log lines and Hub commands stay in order. */
async function inTurn(step: (name: NodeName) => Promise<void>) {
  for (const { name } of nodes) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one Node at a time.
    await step(name);
  }
}

/**
 * The operator's bootstrap on the Hub machine, as one script with Git and no account
 * configuration: a repository asking mise for `yq`, a local record, and a bundle of it.
 */
async function bootstrap(scratch: string) {
  const bundle = join(scratch, 'demo.bundle');
  const created = await runOnMac([
    '/bin/sh',
    '-c',
    [
      'set -e',
      'export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null',
      `cd ${shellWord(scratch)}`,
      'git init -q -b main demo',
      `printf '[tools]\\nyq = "${toolVersion}"\\n' > demo/mise.toml`,
      String.raw`mkdir demo/records && printf '# Bootstrap\n\nCreated for the fleet workspace proof.\n' > demo/records/0001-bootstrap.md`,
      'git -C demo add .',
      'git -C demo -c user.name=Example -c user.email=user@example.com commit -qm bootstrap',
      'git -C demo bundle create -q ../demo.bundle --all',
      'git -C demo rev-parse HEAD',
    ].join('\n'),
  ]);
  return { bundle, commit: success(created).trim() };
}

test.runIf(process.env.HANDSPIKE_RIG === '1')(
  'one bootstrapped workspace reaches a Debian and a macOS Node and leaves both again, one offline each time',
  async () => {
    const recipeSteps = example.get('layers/base/repeats.yaml');
    const baseVariables = example.get('layers/base/variables.yaml');
    const t3Variables = example.get('layers/tag-t3/variables.yaml');
    if (!recipeSteps || !baseVariables || !t3Variables) {
      throw new Error('The recipe skill lost a file of its workspace example.');
    }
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
    const scratch = makeScratchDirectory('fleet-workspaces');
    const database = join(scratch, 'hub', 'hub.db');
    const checkout = join(scratch, 'fleet');
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(checkout, path)), { recursive: true });
      writeFileSync(join(checkout, path), text);
    };
    const hub = (...args: string[]) =>
      runOnMac(['bun', hubMain, 'node', ...args, '--database', database]);

    // One operator action on the Hub machine bootstraps the workspace.
    const seed = await bootstrap(scratch);
    say(`bootstrap: commit ${seed.commit}, yq ${toolVersion}, one record, bundled once`);

    // The operator prepares each guest: Git, jq and curl, the same bundle at the same path, the
    // pinned mise, and T3 Code with a read-only project reader. The guest folder is removed at the
    // end, and the fixture with it.
    const guests = await Promise.all(
      nodes.map(async (node, index) => {
        const machine = machines[index] as Machine;
        const guest = guestOf(machine, rig.knownHostsFile, 'handspike-fleet-workspaces', onEnd);
        success(await guest.reset());
        onEnd(async () => {
          await guest.remove();
        });
        const folder = success(await guest.run('pwd')).trim();
        const asAccount = (script: string) =>
          guest.run(`export HOME="$PWD/home" PATH="$PWD/home/.local/bin:/usr/bin:/bin"; ${script}`);
        if ((await guest.run('command -v git && command -v jq && command -v curl')).code !== 0) {
          expect(machine.kind, 'the macOS image ships git, jq and curl').toBe('linux');
          success(
            await guest.run(
              'sudo -S -p "" sh -c "DEBIAN_FRONTEND=noninteractive apt-get -qq update && DEBIAN_FRONTEND=noninteractive apt-get -qq install -y git jq curl >/dev/null"',
              Bun.file(machine.passwordFile),
            ),
          );
        }
        success(await guest.run(`mkdir -m 700 ${fixture}`));
        onEnd(async () => {
          await guest.run(`rm ${remote}; rmdir ${fixture}`, undefined, false);
        });
        expect(
          success(
            await guest.run(
              `cat > ${remote} && git ls-remote ${remote} HEAD`,
              Bun.file(seed.bundle),
            ),
          ),
        ).toContain(seed.commit);
        await installMise(guest, machine);
        success(await guest.run(`export HOME="$PWD/home"; ${t3InstallScript(machine.kind)}`));
        guest.leave(`HOME="$PWD/home" bash -c ${shellWord(t3ServeCommand(t3Port))}`);
        success(await guest.run(t3ReadyCommand(t3Port)));
        success(await asAccount(t3PrepareReader(t3Port)));
        return { asAccount, folder, guest, machine, ...node };
      }),
    );
    for (const { guest, machine } of guests) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one build at a time.
      await uploadPrograms(guest, machine, scratch);
    }
    const on = (name: NodeName) => guests.find((g) => g.name === name)!;

    // The fleet declares the steps once, from the skill, and the entry in the dev scope. Both
    // Nodes are tagged dev and t3.
    for (const { name, os } of nodes) {
      write(
        `fleet/hosts/${name}.yaml`,
        `name: ${name}\nos: ${os}\ncheckInInterval: 10\ngrants: [apply]\ntags: [dev, t3]\n`,
      );
    }
    write('layers/base/packages.yaml', 'inventory: false\nitems: []\n');
    write('layers/base/repeats.yaml', recipeSteps);
    write('layers/base/variables.yaml', baseVariables);
    write('layers/tag-t3/variables.yaml', t3Variables);
    write(
      'layers/tag-dev/repeats.yaml',
      entry(`\n      dir: "\${workspaces.root}/demo"\n      remote: ${shellWord(remote)}`),
    );

    const address = gatewayOf(guests[0]!.machine);
    expect(gatewayOf(guests[1]!.machine)).toBe(address);
    const serving = hubServing(database, address, onEnd);
    await serving.start(['bun', hubMain], ['--fleet', checkout]);
    const relays = new Map<NodeName, Awaited<ReturnType<typeof relayTo>>>();
    for (const { guest, name } of guests) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one relay and pairing at a time.
      const relay = await relayTo(address, serving.port, onEnd);
      relays.set(name, relay);
      // oxlint-disable-next-line eslint/no-await-in-loop -- one pairing at a time.
      await pairAndServe(guest, relay.origin, name, (code) => hub('approve', name, '--code', code));
    }

    const row = async (name: NodeName) =>
      listSchema
        .parse(JSON.parse(success(await hub('list', '--fleet', checkout))))
        .find((r) => r.node === name);
    const plan = async (name: NodeName) => {
      const answer = planAnswerSchema.parse(
        JSON.parse(success(await hub('plan', name, '--fleet', checkout))),
      );
      if (answer.outcome !== 'planned') {
        throw new Error(`No plan for ${name}: ${JSON.stringify(answer)}`);
      }
      return answer.plan;
    };
    const runOf = async (name: NodeName) =>
      (await plan(name)).run.map((o) => o.operation.id).toSorted();
    // Resolve the installed binary directly. Running mise exec could install a missing tool.
    const evidence = async (name: NodeName) => {
      const lines = success(
        await on(name).asAccount(
          'cd home/work/demo && git rev-parse HEAD && git remote get-url origin && git status --porcelain && test -s records/0001-bootstrap.md && tool=$(mise which yq) && "$tool" --version',
        ),
      )
        .trim()
        .split('\n');
      return { commit: lines[0], remote: lines[1], rest: lines.slice(2) };
    };
    const projects = async (name: NodeName) => {
      const { asAccount, folder } = on(name);
      return projectsSchema
        .parse(JSON.parse(success(await asAccount(t3ProjectsCommand))))
        .projects.filter((p) => p.deletedAt === null)
        .map(({ id, workspaceRoot, archivedAt, updatedAt }) => ({
          archivedAt,
          id,
          updatedAt,
          workspaceRoot: workspaceRoot.startsWith(`${folder}/home/`)
            ? workspaceRoot.slice(`${folder}/home/`.length)
            : workspaceRoot,
        }));
    };
    const expectNoClone = async (name: NodeName) => {
      success(await on(name).guest.run('test ! -e home/work/demo'));
    };

    // The Hub plans the same three steps for each Node once its facts arrive, read-only.
    await Promise.all(nodes.map(({ name }) => expect.poll(() => runOf(name), wait).toEqual(steps)));
    await inTurn(async (name) => {
      const planned = await plan(name);
      expect(planned.held).toEqual([]);
      await expectNoClone(name);
      say(`${name} plan: ${planned.changes.map((c) => `${c.item} (${c.action})`).join(', ')}`);
    });

    // node-b has reported and goes offline. node-a's apply completes; node-b's reaches no Agent.
    relays.get('node-b')!.hold(true);
    await expect.poll(() => row('node-b'), wait).toMatchObject({ state: 'reported' });
    const runA = completed(await hub('apply', 'node-a', '--yes'));
    say(`node-a apply: run ${runA.run} completed ${runA.operations.length} operations`);
    const missed = await hub('apply', 'node-b', '--yes');
    expect(missed.code, missed.stderr + missed.stdout).toBe(75);
    expect(JSON.parse(missed.stdout)).toMatchObject({
      behind: { reason: 'unreached' },
      outcome: 'not-pushed',
    });
    expect(await row('node-b')).toMatchObject({ behind: true, state: 'reported' });
    await expectNoClone('node-b');
    say('node-b apply while offline: not pushed, behind (unreached), no clone on the guest');

    // node-b reports again and catches up with no further apply.
    const releasedAt = Date.now();
    relays.get('node-b')!.hold(false);
    await inTurn(async (name) => {
      await expect.poll(() => row(name), wait).toMatchObject({ behind: false, state: 'ready' });
    });
    const caught = await row('node-b');
    expect(Date.parse(caught?.lastReportAt ?? '')).toBeGreaterThan(releasedAt);
    say(`node-b after reconnect: ready, behind false, last report ${caught?.lastReportAt}`);

    // Both Nodes hold the bootstrapped commit, the requested tool and one T3 Code project.
    const placed = new Map<NodeName, Awaited<ReturnType<typeof projects>>>();
    await inTurn(async (name) => {
      const held = await evidence(name);
      expect(held).toEqual({
        commit: seed.commit,
        remote,
        rest: [expect.stringContaining(`v${toolVersion}`)],
      });
      const registered = await projects(name);
      expect(registered).toEqual([
        expect.objectContaining({ archivedAt: null, workspaceRoot: 'work/demo' }),
      ]);
      placed.set(name, registered);
      say(`${name}: commit ${held.commit}, ${held.rest[0]}, t3 project ${registered[0]!.id}`);
    });

    // Activity shows each placement change planned and completed in one run per Node, and none
    // failed or interrupted.
    await inTurn(async (name) => {
      const entries = activitySchema
        .parse(JSON.parse(success(await hub('activity', name, '--limit', '500'))))
        .filter((e) => e.source === 'operator' && steps.includes(e.subject));
      const runs = steps.map(
        (step) =>
          entries.find(
            (planned) =>
              planned.subject === step &&
              planned.event === 'planned' &&
              entries.some(
                (e) => e.subject === step && e.run === planned.run && e.event === 'completed',
              ),
          )?.run,
      );
      expect(runs.every((run) => run !== undefined && run === runs[0])).toBe(true);
      expect(entries.filter((e) => ['failed', 'interrupted'].includes(e.event))).toEqual([]);
      if (name === 'node-a') {
        expect(runs[0]).toBe(runA.run);
      } else {
        expect(runs[0]).not.toBe(runA.run);
      }
      say(`${name} activity: ${steps.length} steps planned and completed in run ${runs[0]}`);
    });

    // A repeat plan is empty, and an apply pushes nothing and leaves the workspace as it is.
    await inTurn(async (name) => {
      await expect.poll(() => runOf(name), wait).toEqual([]);
      expect(JSON.parse(success(await hub('apply', name, '--yes')))).toMatchObject({
        outcome: 'nothing-to-do',
      });
      expect((await evidence(name)).commit).toBe(seed.commit);
      expect(await projects(name)).toEqual(placed.get(name));
    });
    say('repeat: empty plan and nothing to do on both Nodes');

    // Withdrawing the entry retires its checks on each Node and leaves the clone and project.
    write('layers/tag-dev/repeats.yaml', entry(' null'));
    await inTurn(async (name) => {
      const withdrawal = await plan(name);
      expect(withdrawal.changes.map((c) => [c.item, c.action])).toEqual([
        ['workspace.demo.clone', 'remove'],
        ['workspace.demo.t3', 'remove'],
        ['workspace.demo.tools', 'remove'],
      ]);
      completed(await hub('apply', name, '--yes'));
      await expect.poll(() => runOf(name), wait).toEqual([]);
      expect((await evidence(name)).commit).toBe(seed.commit);
      expect(await projects(name)).toEqual(placed.get(name));
    });
    say('withdrawal: checks retired on both Nodes, clones and T3 Code projects kept');

    // Declaring the entry absent where it is declared removes the workspace from both Nodes,
    // node-b offline at first: its T3 Code project, its mise trust and its clean, pushed clone go,
    // and yq stays installed.
    const removed = async (name: NodeName) => {
      const { asAccount, guest } = on(name);
      success(await guest.run('test ! -e home/work/demo'));
      expect(await projects(name)).toEqual([]);
      const left = success(
        await asAccount(
          `find home/.local/state/mise/trusted-configs -lname "*/work/demo" | wc -l && test -d home/.local/share/mise/installs/yq/${toolVersion} && echo installed`,
        ),
      );
      expect(left.trim().split('\n')).toEqual(['0', 'installed']);
    };
    write(
      'layers/tag-dev/repeats.yaml',
      entry(
        `\n      dir: "\${workspaces.root}/demo"\n      remote: ${shellWord(remote)}\n      state: absent`,
      ),
    );
    const read = 'scripts.outputs:workspace.demo.clone';
    await inTurn(async (name) => {
      // The downs of clone and tools wait for their facts, as their applies did.
      await expect.poll(() => runOf(name), wait).toEqual([read, ...steps].toSorted());
      const removal = (await plan(name)).run.map(({ operation }) => [
        operation.id,
        operation.requires.toSorted(),
      ]);
      say(
        `${name} removal plan: ${removal.map(([id, after]) => `${String(id)} after [${String(after)}]`).join('; ')}`,
      );
      const [clone, t3, tools] = steps;
      expect(Object.fromEntries(removal)).toEqual({
        [read]: [],
        [clone!]: [t3, tools],
        [t3!]: [read],
        [tools!]: [read],
      });
    });
    relays.get('node-b')!.hold(true);
    await expect.poll(() => row('node-b'), wait).toMatchObject({ state: 'reported' });
    const removalA = completed(await hub('apply', 'node-a', '--yes'));
    await removed('node-a');
    say(`node-a removal: run ${removalA.run} completed ${removalA.operations.length} operations`);
    const missedRemoval = await hub('apply', 'node-b', '--yes');
    expect(missedRemoval.code, missedRemoval.stderr + missedRemoval.stdout).toBe(75);
    expect(await row('node-b')).toMatchObject({ behind: true, state: 'reported' });
    expect((await evidence('node-b')).commit).toBe(seed.commit);
    say('node-b removal while offline: not pushed, behind, clone still there');
    const returnedAt = Date.now();
    relays.get('node-b')!.hold(false);
    await inTurn(async (name) => {
      await expect.poll(() => row(name), wait).toMatchObject({ behind: false, state: 'ready' });
    });
    expect(Date.parse((await row('node-b'))?.lastReportAt ?? '')).toBeGreaterThan(returnedAt);
    await expect
      .poll(async () => (await on('node-b').guest.run('test -e home/work/demo')).code, wait)
      .toBe(1);
    await removed('node-b');
    say('node-b after reconnect: removed its clone, trust and T3 Code project; yq stays');
    // On each Node the clone's down completed after the downs of its consumers.
    await inTurn(async (name) => {
      const done = activitySchema
        .parse(JSON.parse(success(await hub('activity', name, '--limit', '500'))))
        .filter((e) => e.source === 'operator' && e.event === 'completed');
      const last = (subject: string) => done.findLastIndex((e) => e.subject === subject);
      const [clone, t3, tools] = steps.map(last);
      expect(Math.min(t3!, tools!)).toBeGreaterThan(last('scripts.outputs:workspace.demo.clone'));
      expect(clone).toBeGreaterThan(Math.max(t3!, tools!));
    });
    say('activity: on each Node the clone down completed after the t3 and tools downs');

    // Every Node has applied the absence, so the entry can go: null keeps it withdrawn.
    write('layers/tag-dev/repeats.yaml', entry(' null'));
    await inTurn(async (name) => {
      await expect.poll(() => runOf(name), wait).toEqual([]);
    });
    say('absent entry replaced with null: nothing to plan on either Node');
  },
  1200000,
);
