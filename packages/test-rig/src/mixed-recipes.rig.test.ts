import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { planAnswerSchema, runRecordSchema, stateAnswerSchema } from '@handspike/api/requests.js';
import type { PlanView } from '@handspike/api/requests.js';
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
import {
  t3InstallScript,
  t3PrepareReader,
  t3ProjectsCommand,
  t3ReadyCommand,
  t3ServeCommand,
} from './t3-code.js';
import { rustupInstallScript, uvInstallScript } from './toolchains.js';

// Mixed-tool recipes on the rig's disposable machines (HSPK-a128, phase 3), with the shipped
// programs as delivery.rig.test.ts runs them. One fleet writes the same declarations a person
// would: a Python API with a uv environment and an editor registration, a Rust CLI with a
// toolchain and no editor, and a folder of existing notes that only the editor registers. Git,
// uv, rustup and T3 Code are the real programs, pinned and installed by the operator, and the
// Git remotes are bare repositories on the guest. Two Nodes share each guest, each with its own
// home folder, state folder and T3 Code server: `node-a` applies at once, and `node-b` misses an
// apply while its relay refuses connections. The tests of a machine run in order, each from
// where the one before left it.

const runs = process.env.HANDSPIKE_RIG === '1';
const minute = 60 * 1000;
vi.setConfig({ hookTimeout: 30 * minute, testTimeout: 15 * minute });

const checkInSeconds = 10;
const wait = { interval: 2000, timeout: 4 * minute };
const guestFolder = 'handspike-mixed';
const toolchain = '1.85.0';

const nodeNames = ['node-a', 'node-b'] as const;
type NodeName = (typeof nodeNames)[number];
/** Each Node's home and state folder on the guest, in the guest folder, and its T3 Code port. */
const placeOf = (node: NodeName) =>
  node === 'node-a'
    ? { home: 'home-a', port: 47631, state: 'state-a' }
    : { home: 'home-b', port: 47632, state: 'state-b' };

const fixture = (name: string) =>
  readFileSync(join(import.meta.dirname, '../fixtures/mixed-recipes', name), 'utf8');

const step = (name: string) => `scripts.step:${name}`;
const move = (from: string, to: string) => `scripts.move:${JSON.stringify([from, to])}`;
const names = {
  apiClone: 'api.source.clone',
  apiEditor: 'api.editor.register',
  apiEnv: 'api.env.sync',
  cliClone: 'cli.source.clone',
  cliTools: 'cli.tools.toolchain',
  notes: 'notes-editor.register',
};
const extracted = {
  apiClone: 'api.project.source.clone',
  apiEditor: 'api.project.editor.register',
  apiEnv: 'api.project.env.sync',
};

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
const endedSchema = z.object({ outcome: z.literal('ended'), run: runRecordSchema });

// The tag's recipes.yaml. The API is declared inline, as the design's first example writes it.
type Venv = '.venv' | '.venv-api';
type Declared = {
  /** The uses to add to `api`'s compose, or the named recipe's use. */
  api: 'direct' | 'extracted' | 'absent' | 'extracted-absent' | 'editor-absent';
  cli: 'present' | 'absent';
  notes: 'present' | 'absent';
  venv: Venv;
};
/** A fleet variable reference as the YAML writes it. */
const ref = (name: string) => `$\u007B${name}}`;
const api = (declared: Declared) => {
  const remote = `"${ref('remotes')}/api.git"`;
  const path = `"${ref('projects')}/api"`;
  if (declared.api === 'extracted' || declared.api === 'extracted-absent') {
    const absent = declared.api === 'extracted-absent' ? '    state: absent\n' : '';
    return `  api:\n    recipe: python-workstation-project\n    with: {path: ${path}, remote: ${remote}}\n${absent}`;
  }
  const state = declared.api === 'absent' ? '    state: absent\n' : '';
  const editor = declared.api === 'editor-absent' ? ', state: absent' : '';
  return [
    '  api:',
    '    recipe: development-project',
    `    with: {path: ${path}, remote: ${remote}}`,
    '    compose:',
    `      env: {recipe: uv-environment, with: {directory: {ref: source}, venv: ${declared.venv}}}`,
    `      editor: {recipe: t3-project, with: {directory: {ref: source}}${editor}}`,
    state,
  ]
    .join('\n')
    .replace(/\n+$/u, '\n');
};
const tagRecipes = (declared: Declared) =>
  [
    'use:',
    api(declared).replace(/\n$/u, ''),
    '  cli:',
    '    recipe: development-project',
    `    with: {path: "${ref('projects')}/cli", remote: "${ref('remotes')}/cli.git"}`,
    '    compose:',
    '      tools: {recipe: rustup-toolchain, with: {directory: {ref: source}}}',
    ...(declared.cli === 'absent' ? ['    state: absent'] : []),
    '  notes-editor:',
    '    recipe: t3-project',
    `    with: {directory: "${ref('documents')}/notes"}`,
    ...(declared.notes === 'absent' ? ['    state: absent'] : []),
    '',
  ].join('\n');

const success = (result: CommandResult) => {
  expect(result.code, `${result.stderr} ${result.stdout}`).toBe(0);
  return result.stdout;
};
/** The base recipes with the named recipe the API moves into. */
const withExtraction = () =>
  Bun.YAML.stringify({
    recipes: {
      ...(Bun.YAML.parse(fixture('recipes.yaml')) as { recipes: object }).recipes,
      ...(Bun.YAML.parse(fixture('python-workstation-project.yaml')) as object),
    },
  });
const requiresOf = (planned: PlanView) =>
  Object.fromEntries(
    planned.run.map(({ operation }) => [operation.id, operation.requires.toSorted()]),
  );

const initial: Declared = { api: 'direct', cli: 'present', notes: 'present', venv: '.venv' };
const after: Declared = { ...initial, venv: '.venv-api' };

for (const kind of ['linux', 'macos'] as const) {
  const say = (line: string) => {
    console.info(`[mixed recipes ${kind}] ${line}`);
  };
  describe.runIf(runs)(`mixed-tool recipes on the ${kind} guest`, () => {
    let rig: Rig;
    let machine: Machine;
    let scratch = '';
    let database = '';
    let checkout = '';
    let folder = '';
    let guest: Guest;
    const relays = new Map<NodeName, Awaited<ReturnType<typeof relayTo>>>();
    const agents = new Map<NodeName, GuestProgram>();
    const ends: (() => Promise<void> | void)[] = [];
    const onEnd: OnEnd = (stop) => {
      ends.push(stop);
    };
    let apiCommit = '';
    let cliCommit = '';

    const hub = (...args: string[]) =>
      runOnMac(['bun', hubMain, 'node', ...args, '--database', database]);
    const writeIn = (path: string, text: string) => {
      mkdirSync(dirname(join(checkout, path)), { recursive: true });
      writeFileSync(join(checkout, path), text);
    };
    const declare = (declared: Declared, recipes = fixture('recipes.yaml')) => {
      writeIn('layers/base/recipes.yaml', recipes);
      writeIn('layers/tag-dev/recipes.yaml', tagRecipes(declared));
    };
    /** Runs `script` as the Node's managed account, with its tools on PATH, in the guest folder. */
    const asAccount = (node: NodeName, script: string) => {
      const { home } = placeOf(node);
      return guest.run(
        `export HOME="$PWD/${home}" PATH="$PWD/${home}/.local/bin:$PWD/${home}/.cargo/bin:/usr/bin:/bin:/usr/sbin:/sbin"; cd "$HOME" || exit 90; ${script}`,
      );
    };
    const inTurn = async (each: (node: NodeName) => Promise<void>) => {
      for (const node of nodeNames) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one Node at a time, in order.
        await each(node);
      }
    };

    const row = async (node: NodeName) =>
      listSchema
        .parse(JSON.parse(success(await hub('list', '--fleet', checkout))))
        .find((r) => r.node === node);
    const plan = async (node: NodeName): Promise<PlanView> => {
      const answer = planAnswerSchema.parse(
        JSON.parse(success(await hub('plan', node, '--fleet', checkout))),
      );
      if (answer.outcome !== 'planned') {
        throw new Error(`No plan for ${node}: ${JSON.stringify(answer)}`);
      }
      return answer.plan;
    };
    const runOf = async (node: NodeName) =>
      (await plan(node)).run.map(({ operation }) => operation.id).toSorted();
    const untilRun = (node: NodeName, ids: readonly string[]) =>
      expect.poll(() => runOf(node), wait).toEqual([...ids].toSorted());
    /** `node apply --yes`, checked to end with the run accepted and every operation completed. */
    const completed = async (node: NodeName) => {
      const { run } = endedSchema.parse(JSON.parse(success(await hub('apply', node, '--yes'))));
      expect(run.outcome).toBe('accepted');
      expect(run.operations.filter((op) => op.status !== 'completed')).toEqual([]);
      say(
        `${node} apply: run ${run.run}: ${run.operations.map((op) => `${op.id} ${op.status}`).join(', ')}`,
      );
      return run;
    };
    /** `node apply --yes` that ended with a failed operation: what each operation did. */
    const applyEnded = async (node: NodeName) => {
      const { run } = endedSchema.parse(JSON.parse((await hub('apply', node, '--yes')).stdout));
      say(
        `${node} apply: run ${run.run}: ${run.operations.map((op) => `${op.id} ${op.status}${op.detail === undefined ? '' : ` (${op.detail})`}`).join(', ')}`,
      );
      return Object.fromEntries(run.operations.map((op) => [op.id, op.status]));
    };
    const nothingToDo = async (node: NodeName) => {
      expect(JSON.parse(success(await hub('apply', node, '--yes')))).toMatchObject({
        outcome: 'nothing-to-do',
      });
    };
    const activity = async (node: NodeName) =>
      activitySchema.parse(JSON.parse(success(await hub('activity', node, '--limit', '500'))));
    const state = async (node: NodeName) => {
      const { home } = placeOf(node);
      return stateAnswerSchema.parse(
        JSON.parse(success(await guest.run(`HOME="$PWD/${home}" ./handspike state --format json`))),
      );
    };
    /** The T3 Code projects of the Node's own server, by workspace root relative to its home. */
    const projects = async (node: NodeName) => {
      const prefix = `${folder}/${placeOf(node).home}/`;
      return projectsSchema
        .parse(JSON.parse(success(await asAccount(node, t3ProjectsCommand))))
        .projects.filter((p) => p.deletedAt === null)
        .map(({ id, workspaceRoot, updatedAt }) => ({
          id,
          updatedAt,
          workspaceRoot: workspaceRoot.startsWith(prefix)
            ? workspaceRoot.slice(prefix.length)
            : workspaceRoot,
        }))
        .toSorted((a, b) => a.workspaceRoot.localeCompare(b.workspaceRoot));
    };
    const roots = async (node: NodeName) => (await projects(node)).map((p) => p.workspaceRoot);
    /** Inode and change time of each path, which a reinstall or a recreate would change. */
    const stamps = async (node: NodeName, paths: readonly string[]) =>
      success(
        await asAccount(
          node,
          `stat ${kind === 'linux' ? "-c '%n %i %Z'" : "-f '%N %i %c'"} ${paths.join(' ')}`,
        ),
      );
    const exists = async (node: NodeName, path: string) =>
      (await asAccount(node, `test -e ${shellWord(path)}`)).code === 0;
    const toolchainOf = async (node: NodeName) =>
      (
        await asAccount(
          node,
          `cd projects/cli && RUSTUP_AUTO_INSTALL=0 rustup show active-toolchain 2>&1`,
        )
      ).stdout.trim();

    /** The operator's preparation of one Node's account: its tools, T3 Code and a project reader. */
    const prepare = async (node: NodeName) => {
      const { home, port } = placeOf(node);
      success(await guest.run(`mkdir -p ${home}/documents/notes ${home}/projects`));
      success(await guest.run(`printf 'existing notes\\n' > ${home}/documents/notes/today.md`));
      for (const script of [
        uvInstallScript(kind),
        rustupInstallScript(kind),
        t3InstallScript(kind),
      ]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one download at a time.
        success(await guest.run(`export HOME="$PWD/${home}"; ${script}`));
      }
      agents.set(
        node,
        guest.leave(`HOME="$PWD/${home}" bash -c ${shellWord(t3ServeCommand(port))}`),
      );
      success(await guest.run(t3ReadyCommand(port)));
      success(await asAccount(node, t3PrepareReader(port)));
    };
    /** The operator makes the API and the CLI with their own tools and publishes bare remotes. */
    const bootstrap = async () => {
      const made = success(
        await asAccount(
          'node-a',
          [
            'set -e',
            'cd "$HOME/.."',
            'export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null',
            'g() { git -c user.name=Example -c user.email=user@example.com "$@"; }',
            'mkdir -p remotes build/api build/cli/src',
            'cd build/api',
            'git init -q -b main',
            String.raw`printf '[project]\nname = "api"\nversion = "0.1.0"\nrequires-python = ">=3.9"\ndependencies = []\n' > pyproject.toml`,
            'uv lock --no-python-downloads >/dev/null 2>&1',
            String.raw`printf 'print("api")\n' > main.py`,
            'git add . && g commit -qm bootstrap',
            'git rev-parse HEAD',
            'cd ../cli',
            'git init -q -b main',
            String.raw`printf '[toolchain]\nchannel = "${toolchain}"\nprofile = "minimal"\n' > rust-toolchain.toml`,
            String.raw`printf '[package]\nname = "cli"\nversion = "0.1.0"\nedition = "2021"\n' > Cargo.toml`,
            String.raw`printf 'fn main() {}\n' > src/main.rs`,
            'git add . && g commit -qm bootstrap',
            'git rev-parse HEAD',
            'cd ../..',
            'git clone -q --bare build/api remotes/api.git',
            'git clone -q --bare build/cli remotes/cli.git',
          ].join('\n'),
        ),
      )
        .trim()
        .split('\n');
      apiCommit = made[0] ?? '';
      cliCommit = made[1] ?? '';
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
      scratch = mkdtempSync(join(scratchRoot, `mixed-${kind}-`));
      database = join(scratch, 'hub', 'hub.db');
      checkout = join(scratch, 'fleet');

      guest = guestOf(machine, rig.knownHostsFile, guestFolder, onEnd);
      success(await guest.reset());
      folder = success(await guest.run('pwd')).trim();
      // Git, jq and curl: the macOS image ships them, and the Debian one gets them from apt.
      if ((await guest.run('command -v git && command -v jq && command -v curl')).code !== 0) {
        expect(kind, 'the macOS image ships git, jq and curl').toBe('linux');
        success(
          await guest.run(
            'sudo -S -p "" sh -c "DEBIAN_FRONTEND=noninteractive apt-get -qq update && DEBIAN_FRONTEND=noninteractive apt-get -qq install -y git jq curl >/dev/null"',
            Bun.file(machine.passwordFile),
          ),
        );
      }
      for (const node of nodeNames) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one account at a time.
        await prepare(node);
      }
      await bootstrap();
      say(`bootstrap: api ${apiCommit}, cli ${cliCommit}, bare remotes on the guest`);

      const builds = join(scratch, 'builds');
      mkdirSync(builds);
      for (const [program, file] of [
        ['agent', 'handspike-agent'],
        ['cli', 'handspike'],
      ] as const) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one build and copy at a time.
        const built = await compile(program, machine, builds);
        success(
          // oxlint-disable-next-line eslint/no-await-in-loop -- as above.
          await guest.run(`umask 077; cat > ${file} && chmod 700 ${file}`, Bun.file(built)),
        );
      }

      // The fleet: each Node tagged dev, its absolute folders as variables.
      for (const node of nodeNames) {
        const { home } = placeOf(node);
        writeIn(
          `fleet/hosts/${node}.yaml`,
          `name: ${node}\nos: ${kind === 'linux' ? 'debian' : 'darwin'}\ncheckInInterval: ${String(checkInSeconds)}\ngrants: [apply]\ntags: [dev]\n`,
        );
        writeIn(
          `layers/host-${node}/variables.yaml`,
          `projects: ${folder}/${home}/projects\ndocuments: ${folder}/${home}/documents\nremotes: ${folder}/remotes\n`,
        );
      }
      writeIn('layers/base/packages.yaml', 'inventory: false\nitems: []\n');
      declare(initial);

      const address = gatewayOf(machine);
      const serving = hubServing(database, address, onEnd);
      await serving.start(['bun', hubMain], ['--fleet', checkout]);
      for (const node of nodeNames) {
        const { home, state: stateFolder } = placeOf(node);
        // oxlint-disable-next-line eslint/no-await-in-loop -- one relay and pairing at a time.
        const relay = await relayTo(address, serving.port, onEnd);
        relays.set(node, relay);
        const pair = (extra: string) =>
          guest.run(
            `HOME="$PWD/${home}" ./handspike-agent pair --hub ${shellWord(relay.origin)} --node ${node} --state "$PWD/${stateFolder}"${extra}`,
          );
        // oxlint-disable-next-line eslint/no-await-in-loop -- one pairing at a time.
        const requested = await pair(' --no-wait');
        const asked = z.object({ code: z.string() }).parse(JSON.parse(success(requested)));
        // oxlint-disable-next-line eslint/no-await-in-loop -- as above.
        success(await hub('approve', node, '--code', asked.code));
        // oxlint-disable-next-line eslint/no-await-in-loop -- as above.
        success(await pair(''));
        // The Agent runs as a managed account whose own tools are on its PATH.
        agents.set(
          `agent-${node}` as NodeName,
          guest.leave(
            `HOME="$PWD/${home}" PATH="$PWD/${home}/.local/bin:$PWD/${home}/.cargo/bin:/usr/bin:/bin:/usr/sbin:/sbin" exec ./handspike-agent serve --listen 127.0.0.1:0 --state "$PWD/${stateFolder}" --check-in-interval ${String(checkInSeconds)}`,
          ),
        );
      }
    });

    afterEach(({ task }) => {
      if (task.result?.state === 'fail') {
        for (const [name, program] of agents) {
          say(`${name} said:\n${program.output().slice(-4000)}`);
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
          await guest.remove();
        }
      } finally {
        if (scratch !== '') {
          rmSync(scratch, { force: true, recursive: true });
        }
      }
    });

    const placed = Object.values(names).map(step);

    test('API, CLI and notes land together, a Node that missed an apply catches up on the current plan, and a second apply does nothing', async () => {
      await inTurn(async (node) => {
        await untilRun(node, placed);
      });
      await inTurn(async (node) => {
        const planned = await plan(node);
        expect(planned.held).toEqual([]);
        // The API's two consumers wait for its checkout only. The CLI's toolchain waits for the
        // CLI's checkout. The notes registration waits for nothing, and no step registers the CLI.
        expect(requiresOf(planned)).toEqual({
          [step(names.apiClone)]: [],
          [step(names.apiEditor)]: [step(names.apiClone)],
          [step(names.apiEnv)]: [step(names.apiClone)],
          [step(names.cliClone)]: [],
          [step(names.cliTools)]: [step(names.cliClone)],
          [step(names.notes)]: [],
        });
        say(
          `${node} plan: ${planned.run.map(({ operation }) => `${operation.id} after [${operation.requires.join(', ')}]`).join('; ')}`,
        );
        expect(await exists(node, 'projects/api')).toBe(false);
        expect(await exists(node, 'projects/cli')).toBe(false);
      });

      // node-b reports and then loses the Hub. node-a's apply completes, node-b's reaches no Agent.
      relays.get('node-b')!.hold(true);
      await expect.poll(() => row('node-b'), wait).toMatchObject({ state: 'reported' });
      await completed('node-a');
      const missed = await hub('apply', 'node-b', '--yes');
      expect(missed.code, missed.stderr + missed.stdout).toBe(75);
      expect(JSON.parse(missed.stdout)).toMatchObject({
        behind: { reason: 'unreached' },
        outcome: 'not-pushed',
      });
      expect(await exists('node-b', 'projects/api')).toBe(false);
      say('node-b apply while offline: not pushed, behind (unreached), nothing on the guest');

      // While node-b is away, a routine addition changes: the API's environment moves to a new
      // folder. node-a, already settled, takes the change. node-b never saw the old plan.
      declare(after);
      await untilRun('node-a', [step(names.apiClone), step(names.apiEnv)]);
      await completed('node-a');
      expect(await exists('node-a', 'projects/api/.venv')).toBe(true);
      expect(await exists('node-a', 'projects/api/.venv-api')).toBe(true);
      say('node-a took the changed addition: .venv and .venv-api both exist');

      const returnedAt = Date.now();
      relays.get('node-b')!.hold(false);
      await inTurn(async (node) => {
        await expect.poll(() => row(node), wait).toMatchObject({ behind: false, state: 'ready' });
      });
      const caught = await row('node-b');
      expect(Date.parse(caught?.lastReportAt ?? '')).toBeGreaterThan(returnedAt);
      say(`node-b after reconnect: ready, behind false, last report ${caught?.lastReportAt}`);

      await inTurn(async (node) => {
        // The Node holds the current plan's result: the new environment folder, and the old one
        // only where the old plan ran.
        expect(await exists(node, 'projects/api/.venv-api')).toBe(true);
        expect(await exists(node, 'projects/api/.venv')).toBe(node === 'node-a');
        expect(success(await asAccount(node, 'git -C projects/api rev-parse HEAD')).trim()).toBe(
          apiCommit,
        );
        expect(success(await asAccount(node, 'git -C projects/cli rev-parse HEAD')).trim()).toBe(
          cliCommit,
        );
        expect(await toolchainOf(node)).toContain(`${toolchain}-`);
        // The editor knows the API and the notes, never the CLI. Nothing made or removed the notes.
        expect(await roots(node)).toEqual(['documents/notes', 'projects/api']);
        expect(success(await asAccount(node, 'ls -A documents/notes')).trim()).toBe('today.md');
        const entries = (await activity(node)).filter((e) => e.source === 'operator');
        expect(entries.map((e) => e.subject).filter((s) => s.includes('cli.editor'))).toEqual([]);
        expect(
          new Set(
            entries.map((e) => e.subject).filter((subject) => subject.includes('notes-editor')),
          ),
        ).toEqual(new Set([step(names.notes)]));
        expect(entries.filter((e) => ['failed', 'interrupted'].includes(e.event))).toEqual([]);
        say(
          `${node}: api ${apiCommit.slice(0, 7)}, cli ${cliCommit.slice(0, 7)}, ${await toolchainOf(node)}, t3 projects ${(await roots(node)).join(', ')}`,
        );
      });

      // A second plan is empty and a second apply does nothing.
      await inTurn(async (node) => {
        await untilRun(node, []);
        await nothingToDo(node);
      });
      say('second plan empty and second apply nothing-to-do on both Nodes');
    });

    test('removing only the editor addition leaves the checkout, the environment and the toolchain in place', async () => {
      const before = await stamps('node-a', [
        'projects/api/.git',
        'projects/api/.venv-api',
        'projects/api/uv.lock',
      ]);
      declare({ ...after, api: 'editor-absent' });
      await untilRun('node-a', [step(names.apiClone), step(names.apiEditor)]);
      const ran = await applyEnded('node-a');
      expect(ran[step(names.apiEditor)]).toBe('completed');
      expect(Object.values(ran).every((s) => s === 'completed')).toBe(true);
      expect(await roots('node-a')).toEqual(['documents/notes']);
      expect(
        await stamps('node-a', [
          'projects/api/.git',
          'projects/api/.venv-api',
          'projects/api/uv.lock',
        ]),
      ).toBe(before);
      expect(await toolchainOf('node-a')).toContain(toolchain);
      expect(await exists('node-a', 'projects/cli')).toBe(true);
      say(
        'editor addition absent: only api.editor.register ran; checkout, environment, toolchain untouched',
      );
      // Restoring the declaration registers the checkout again, and the Node settles.
      declare(after);
      await untilRun('node-a', [step(names.apiClone), step(names.apiEditor)]);
      await completed('node-a');
      await untilRun('node-a', []);
      expect(await roots('node-a')).toEqual(['documents/notes', 'projects/api']);
    });

    test('extracting the API into a named recipe plans moves only, reinstalls nothing and keeps monitoring under the new names', async () => {
      const guarded = [
        'projects/api/.git',
        'projects/api/.venv-api',
        'projects/api/uv.lock',
        'projects/cli/.git',
      ];
      const settledStamps = new Map<NodeName, string>();
      const settledProjects = new Map<NodeName, Awaited<ReturnType<typeof projects>>>();
      await inTurn(async (node) => {
        settledStamps.set(node, await stamps(node, guarded));
        settledProjects.set(node, await projects(node));
      });

      declare({ ...after, api: 'extracted' }, withExtraction());
      const moves = [
        move(names.apiClone, extracted.apiClone),
        move(names.apiEnv, extracted.apiEnv),
        move(names.apiEditor, extracted.apiEditor),
      ];
      await inTurn(async (node) => {
        await untilRun(node, moves);
        const planned = await plan(node);
        expect(planned.changes.map((c) => c.action)).toEqual(moves.map(() => 'move'));
        say(
          `${node} extraction plan: ${planned.changes.map((c) => `${c.action} ${c.item}`).join('; ')}`,
        );
        await completed(node);
        await untilRun(node, []);
        expect(await stamps(node, guarded)).toBe(settledStamps.get(node));
        expect(await projects(node)).toEqual(settledProjects.get(node));
      });
      say(
        'extraction applied on both Nodes: nothing reinstalled, checkouts, environment and T3 projects unchanged',
      );

      // Drift is still monitored under the new names: the environment is deleted behind the
      // Agent's back, the next check-in names the moved step, and an apply restores it.
      const { home } = placeOf('node-a');
      success(await guest.run(`rm -r ${home}/projects/api/.venv-api`));
      await expect
        .poll(async () => ((await state('node-a')).drift?.things ?? []).map((t) => t.thing), wait)
        .toEqual([step(extracted.apiEnv)]);
      say(`drift after the move names ${step(extracted.apiEnv)}`);
      await untilRun('node-a', [step(extracted.apiClone), step(extracted.apiEnv)]);
      await completed('node-a');
      await expect.poll(async () => (await state('node-a')).drift?.things ?? [], wait).toEqual([]);
      expect(await exists('node-a', 'projects/api/.venv-api')).toBe(true);
    });

    test('a failed editor cleanup keeps the checkout it consumed, and a checkout with local work refuses its own cleanup', async () => {
      const node = 'node-a';
      // The API goes entirely, but its editor project holds a thread, so the editor down fails:
      // the environment goes, and the checkout, which waits for both, stays.
      const { home } = placeOf(node);
      const thread = success(
        await asAccount(
          node,
          'cd "$HOME" && perl -e "alarm 60; exec @ARGV" t3 thread start --provider codex --model gpt-5 --title proof projects/api hello',
        ),
      ).trim();
      declare({ ...after, api: 'extracted-absent' }, withExtraction());
      await expect
        .poll(async () => (await plan(node)).run.map(({ operation }) => operation.id), wait)
        .toContain(step(extracted.apiClone));
      const first = await applyEnded(node);
      expect(first[step(extracted.apiEditor)]).toBe('failed');
      // The engine holds the checkout's down back: skipped, not a down that refused on its own.
      expect(first[step(extracted.apiClone)]).toBe('skipped');
      expect(first[step(extracted.apiEnv)]).toBe('completed');
      expect(await exists(node, 'projects/api/.venv-api')).toBe(false);
      expect(await exists(node, 'projects/api/.git')).toBe(true);
      expect(await roots(node)).toContain('projects/api');
      expect(success(await asAccount(node, 'cd projects/api && t3 thread list --json'))).toContain(
        thread,
      );
      say(`failed consumer: editor down failed, ${home}/projects/api stays with its thread`);

      // The CLI goes too, with local work in its checkout: the toolchain goes, the checkout stays.
      success(await asAccount(node, String.raw`printf 'unsaved\n' > projects/cli/local-notes.txt`));
      declare({ ...after, api: 'extracted-absent', cli: 'absent' }, withExtraction());
      await expect
        .poll(async () => (await plan(node)).run.map(({ operation }) => operation.id), wait)
        .toContain(step(names.cliClone));
      const second = await applyEnded(node);
      expect(second[step(names.cliTools)]).toBe('completed');
      expect(second[step(names.cliClone)]).toBe('failed');
      expect(second[step(extracted.apiClone)]).toBe('skipped');
      expect(await exists(node, 'projects/cli/local-notes.txt')).toBe(true);
      expect(await toolchainOf(node)).toContain('uninstalled toolchain');
      say('protected local work: cli toolchain removed, checkout kept with local-notes.txt');

      // Once the local work is gone, the next apply removes the checkout.
      success(await asAccount(node, 'rm projects/cli/local-notes.txt'));
      const third = await applyEnded(node);
      expect(third[step(names.cliClone)]).toBe('completed');
      expect(third[step(extracted.apiClone)]).toBe('skipped');
      expect(await exists(node, 'projects/cli')).toBe(false);
      expect(await exists(node, 'projects/api/.git')).toBe(true);
    });

    test('removing the notes registration leaves the existing folder as it was', async () => {
      const node = 'node-b';
      declare(
        { ...after, api: 'extracted-absent', cli: 'absent', notes: 'absent' },
        withExtraction(),
      );
      await expect
        .poll(async () => (await plan(node)).run.map(({ operation }) => operation.id), wait)
        .toContain(step(names.notes));
      const ran = await applyEnded(node);
      expect(ran[step(names.notes)]).toBe('completed');
      expect(await roots(node)).not.toContain('documents/notes');
      expect(success(await asAccount(node, 'ls -A documents/notes')).trim()).toBe('today.md');
      say('notes registration removed; the notes folder and its file stay');
    });
  });
}
