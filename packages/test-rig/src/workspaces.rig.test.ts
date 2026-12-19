import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { planAnswerSchema } from '@handspike/api/requests.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { skillExample } from 'handspike/skills/examples.js';
import { expect, test } from 'vite-plus/test';
import { z } from 'zod';

import { status } from './index.js';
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

// Places two workspaces on one Debian guest with the steps of the recipe skill's worked example,
// read from the skill itself so the proof runs the Bash the skill teaches. One remote is cloned
// fresh. The other already has a clone on another branch, with another remote and local work,
// that the steps must reuse as it is. The Node opts in to T3 Code registration, and the real
// T3 Code CLI and a headless server of its own, with data in the test's home folder, show each
// workspace become a project once. Declaring entries absent then removes a clean, pushed
// workspace and refuses three that hold work: an unpushed commit, an ignored file and a T3 Code
// project with a thread.

const success = (result: CommandResult) => {
  expect(result.code, `${result.stderr} ${result.stdout}`).toBe(0);
  return result.stdout;
};
const say = (line: string) => {
  console.info(`[workspaces] ${line}`);
};
const steps = skillExample('references/workspaces.md').files.get('layers/base/repeats.yaml');
const ids = (entries: string[], suffixes = ['clone', 'tools', 't3']) =>
  entries
    .flatMap((entry) => suffixes.map((step) => `scripts.step:workspace.${entry}.${step}`))
    .toSorted();
// Git as the operator runs it on the guest: no account configuration, a fixed author.
const git = 'git -c user.name=Example -c user.email=user@example.com -c init.defaultBranch=main';
// What a clone holds that the steps must keep: branches, the checked-out one, its commit,
// its remotes and uncommitted work.
const snapshot = (dir: string) =>
  [
    `git -C ${dir} branch --list --format='%(refname:short)'`,
    `git -C ${dir} symbolic-ref --short HEAD`,
    `git -C ${dir} rev-parse HEAD`,
    `git -C ${dir} remote -v`,
    `git -C ${dir} status --porcelain`,
  ].join(' && ');
const t3Port = 47613;
/** The operations that read the clone outputs of these entries for the downs of their consumers. */
const reads = (names: string[]) => names.map((name) => `scripts.outputs:workspace.${name}.clone`);
/** A repeat entry line that withdraws `name`. */
const withdrawn = (name: string) => `    ${name}: null\n`;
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
const activitySchema = z.array(
  z.looseObject({
    event: z.string(),
    reason: z.string().optional(),
    source: z.string(),
    subject: z.string(),
  }),
);
const appliedSchema = z.looseObject({
  record: z.looseObject({
    operations: z.array(
      z.looseObject({ detail: z.string().optional(), id: z.string(), status: z.string() }),
    ),
  }),
});
const t3Check = z
  .object({ workspace: z.object({ steps: z.object({ t3: z.object({ check: z.string() }) }) }) })
  .parse(Bun.YAML.parse(steps ?? '')).workspace.steps.t3.check;

test.runIf(process.env.HANDSPIKE_RIG === '1')(
  'two workspace entries converge on a Debian guest, a withdrawal leaves the clone, and an absent entry removes only a workspace that holds no work',
  async () => {
    if (steps === undefined) {
      throw new Error(
        'The recipe skill has no layers/base/repeats.yaml in references/workspaces.md',
      );
    }
    const rig = await status({ stateDir: process.env.HANDSPIKE_RIG_STATE ?? '.scratch/test-rig' });
    const machine = rig?.machines.find((m) => m.kind === 'linux');
    if (!rig || !machine) {
      throw new Error('Start the linux guest first');
    }
    const ends: (() => Promise<void> | void)[] = [];
    const onEnd: OnEnd = (stop) => {
      ends.push(stop);
    };
    const guest = guestOf(machine, rig.knownHostsFile, 'handspike-workspaces', onEnd);
    const scratch = makeScratchDirectory('workspaces');
    const database = join(scratch, 'hub', 'hub.db');
    const checkout = join(scratch, 'fleet');
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(checkout, path)), { recursive: true });
      writeFileSync(join(checkout, path), text);
    };
    const hub = (...args: string[]) =>
      runOnMac(['bun', hubMain, 'node', ...args, '--database', database]);
    const cli = (args: string) => guest.run(`HOME="$PWD/home" ./handspike ${args} --format json`);
    // A command on the guest as the managed account sees it, with mise on its PATH.
    const asAccount = (script: string) =>
      guest.run(`export HOME="$PWD/home" PATH="$PWD/home/.local/bin:/usr/bin:/bin"; ${script}`);
    try {
      success(await guest.reset());
      const folder = success(await guest.run('pwd')).trim();
      const remote = (name: string) => `${folder}/remotes/${name}.git`;

      // The operator's preparation: git and mise on the Node, two bootstrapped remotes, and an
      // existing clone of one of them with work of its own.
      const prerequisites = await guest.run('command -v git && command -v jq');
      if (prerequisites.code !== 0) {
        success(
          await guest.run(
            'sudo -S -p "" sh -c "DEBIAN_FRONTEND=noninteractive apt-get -qq update && DEBIAN_FRONTEND=noninteractive apt-get -qq install -y git jq >/dev/null"',
            Bun.file(machine.passwordFile),
          ),
        );
      }
      await installMise(guest, machine);
      success(
        await guest.run(
          [
            'set -e',
            `${git} init -q seed-tool`,
            `printf '[env]\\nWORKSPACE_PROOF = "tool"\\n\\n[tools]\\njq = "1.7.1"\\n' > seed-tool/mise.toml`,
            `${git} -C seed-tool add mise.toml && ${git} -C seed-tool commit -qm tool`,
            `${git} clone -q --bare seed-tool ${shellWord(remote('tool'))}`,
            `${git} init -q seed-site && echo site > seed-site/README`,
            `${git} -C seed-site add README && ${git} -C seed-site commit -qm site`,
            `${git} clone -q --bare seed-site ${shellWord(remote('site'))}`,
            `${git} init -q seed-extra && echo extra > seed-extra/README && echo '*.log' > seed-extra/.gitignore`,
            `${git} -C seed-extra add README .gitignore && ${git} -C seed-extra commit -qm extra`,
            `${git} clone -q --bare seed-extra ${shellWord(remote('extra'))}`,
            'rm -rf seed-tool seed-site seed-extra',
            `${git} clone -q ${shellWord(remote('site'))} home/work/site`,
            `${git} -C home/work/site checkout -qb draft`,
            `echo draft > home/work/site/draft && ${git} -C home/work/site add draft && ${git} -C home/work/site commit -qm draft`,
            `${git} -C home/work/site remote set-url origin ${shellWord(remote('site-fork'))}`,
            `${git} -C home/work/site remote add upstream ${shellWord(remote('site'))}`,
            'echo unsaved > home/work/site/notes',
          ].join('\n'),
        ),
      );
      // T3 Code for the managed account: the pinned release, a headless server on loopback with
      // its data in the account's home folder, and two projects the operator already has. One
      // is the folder that holds every workspace, the other the existing site clone.
      success(await guest.run(`export HOME="$PWD/home"; ${t3InstallScript('linux')}`));
      guest.leave(`HOME="$PWD/home" bash -c ${shellWord(t3ServeCommand(t3Port))}`);
      success(await guest.run(t3ReadyCommand(t3Port)));
      success(await asAccount(t3PrepareReader(t3Port)));
      success(
        await asAccount(
          'cd "$HOME" && t3 project add work && t3 project add work/site && mkdir work/other',
        ),
      );
      const projects = async () =>
        projectsSchema
          .parse(JSON.parse(success(await asAccount(t3ProjectsCommand))))
          .projects.filter((p) => p.deletedAt === null)
          .map(({ id, workspaceRoot, archivedAt, updatedAt }) => ({
            archivedAt,
            id,
            updatedAt,
            workspaceRoot: workspaceRoot.slice(`${folder}/home/`.length),
          }))
          .toSorted((a, b) => (a.workspaceRoot < b.workspaceRoot ? -1 : 1));
      const projectsBefore = await projects();
      expect(projectsBefore.map((p) => p.workspaceRoot)).toEqual(['work', 'work/site']);
      // The read-only check must distinguish a registered root from its subdirectories.
      const checkT3 = async (dir: string, register = 'true') =>
        (
          await asAccount(
            `cd "$HOME" && DIR=${shellWord(dir)} REGISTER=${register} bash -c ${shellWord(t3Check)}`,
          )
        ).code;
      expect(await checkT3('work/site')).toBe(0);
      expect(await checkT3('work/other')).toBe(1);
      expect(await checkT3('work/other', 'false')).toBe(0);
      say(
        't3 check: exact root settled, a folder inside another project absent, opted out settled',
      );

      const site = snapshot('home/work/site');
      const siteBefore = success(await guest.run(site));
      say(`existing site clone: ${siteBefore.replaceAll('\n', ' | ')}`);

      write(
        'fleet/hosts/node-a.yaml',
        'name: node-a\nos: debian\ncheckInInterval: 10\ngrants: [apply]\n',
      );
      write('layers/base/packages.yaml', 'inventory: false\nitems: []\n');
      write('layers/base/repeats.yaml', steps);
      write('layers/host-node-a/variables.yaml', 'workspaces:\n  t3: true\n');
      const entries = (siteEntry: string) =>
        `workspace:\n  entries:\n    tool:\n      dir: work/tool\n      remote: ${shellWord(remote('tool'))}\n    site:${siteEntry}\n`;
      write(
        'layers/host-node-a/repeats.yaml',
        entries(`\n      dir: work/site\n      remote: ${shellWord(remote('site'))}`),
      );

      const address = gatewayOf(machine);
      const serving = hubServing(database, address, onEnd);
      await serving.start(['bun', hubMain], ['--fleet', checkout]);
      const relay = await relayTo(address, serving.port, onEnd);
      await uploadPrograms(guest, machine, scratch);
      await pairAndServe(guest, relay.origin, 'node-a', (code) =>
        hub('approve', 'node-a', '--code', code),
      );
      const wait = { interval: 2000, timeout: 150000 };
      const plan = async () => {
        const answer = planAnswerSchema.parse(JSON.parse(success(await cli('plan'))));
        if (answer.outcome !== 'planned') {
          throw new Error(`No plan: ${JSON.stringify(answer)}`);
        }
        return answer;
      };
      const runOf = async () => (await plan()).plan.run.map((o) => o.operation.id).toSorted();

      // The first plan waits for the git and mise facts, then places both entries' steps.
      await expect.poll(runOf, wait).toEqual(ids(['site', 'tool']));
      const first = await plan();
      expect(first.plan.held).toEqual([]);
      say(`first plan: ${first.plan.changes.map((c) => `${c.item} (${c.action})`).join(', ')}`);
      success(await cli(`apply --yes --digest ${first.digest}`));

      // Current evidence on the guest: the fresh clone, its trusted configuration and its tool.
      const tool = success(
        await asAccount(
          'cd home/work/tool && git remote get-url origin && git rev-parse --abbrev-ref HEAD && mise trust --show && mise ls --no-global --missing && mise exec -- jq --version',
        ),
      );
      expect(tool).toContain(remote('tool'));
      expect(tool).toContain('work/tool: trusted');
      expect(tool).not.toContain('untrusted');
      expect(tool).toContain('jq-1.7.1');
      say(`tool clone: ${tool.trim().replaceAll('\n', ' | ')}`);
      const siteAfter = success(await guest.run(site));
      expect(siteAfter).toBe(siteBefore);
      expect(success(await asAccount('cd home/work/site && mise trust --show'))).not.toContain(
        'untrusted',
      );
      say('site clone kept its branch, commit, remotes and unsaved file');
      // The tool workspace is a new project; the operator's two projects are as they were.
      const registered = await projects();
      expect(registered.map((p) => p.workspaceRoot)).toEqual(['work', 'work/site', 'work/tool']);
      expect(registered.slice(0, 2)).toEqual(projectsBefore);
      expect(registered.every((p) => p.archivedAt === null)).toBe(true);
      expect(await checkT3('work/tool')).toBe(0);
      say(`t3 projects: ${registered.map((p) => `${p.workspaceRoot} ${p.id}`).join(', ')}`);

      // Reapplying changes nothing: the plan settles empty, and an apply leaves both clones as
      // they are.
      await expect.poll(runOf, wait).toEqual([]);
      const settled = await plan();
      expect(settled.plan.changes).toEqual([]);
      expect(settled.plan.held).toEqual([]);
      const toolHead = success(await guest.run(snapshot('home/work/tool')));
      const again = z
        .object({ plan: z.object({ run: z.array(z.unknown()) }) })
        .parse(JSON.parse(success(await cli('apply --yes'))));
      expect(again.plan.run).toEqual([]);
      expect(success(await guest.run(snapshot('home/work/tool')))).toBe(toolHead);
      expect(success(await guest.run(site))).toBe(siteBefore);
      expect(await runOf()).toEqual([]);
      expect(await projects()).toEqual(registered);
      say('second plan and apply: no operation, T3 Code projects unchanged');

      // Withdrawing an entry retires its checks and leaves the clone and its work.
      write('layers/host-node-a/repeats.yaml', entries(' null'));
      const withdrawal = await plan();
      expect(withdrawal.plan.changes.map((c) => [c.item, c.action])).toEqual([
        ['workspace.site.clone', 'remove'],
        ['workspace.site.t3', 'remove'],
        ['workspace.site.tools', 'remove'],
      ]);
      say(`withdrawal plan: ${withdrawal.plan.changes.map((c) => c.detail).join('; ')}`);
      success(await cli(`apply --yes --digest ${withdrawal.digest}`));
      expect(success(await guest.run(site))).toBe(siteBefore);
      await expect.poll(runOf, wait).toEqual([]);
      expect(await projects()).toEqual(registered);
      say('withdrawn site clone and its T3 Code project left in place');

      // Declaring tool absent in the Node's scope, with its values restated, removes it: the
      // T3 Code project, the mise trust and the clean, pushed checkout go, the tools stay.
      const declare = (...lines: string[]) =>
        write('layers/host-node-a/repeats.yaml', `workspace:\n  entries:\n${lines.join('')}`);
      const entryOf = (name: string, from: string, state = 'present') =>
        `    ${name}:\n      dir: work/${name}\n      remote: ${shellWord(remote(from))}\n      state: ${state}\n`;
      const trusted = async (name: string) =>
        Number(
          success(
            await guest.run(
              `find home/.local/state/mise/trusted-configs -lname ${shellWord(`*/work/${name}`)} | wc -l`,
            ),
          ).trim(),
        );
      const jqInstalled = 'ls home/.local/share/mise/installs/jq';
      expect(await trusted('tool')).toBe(1);
      expect(success(await guest.run(jqInstalled))).toContain('1.7.1');
      declare(entryOf('tool', 'tool', 'absent'), withdrawn('site'));
      // The downs of clone and tools wait for their facts, as their applies did.
      await expect.poll(runOf, wait).toEqual([...reads(['tool']), ...ids(['tool'])].toSorted());
      const removal = await plan();
      const removalRun = removal.plan.run.map((o) => o.operation.id);
      expect(removalRun[0]).toBe('scripts.outputs:workspace.tool.clone');
      expect(removalRun.slice(1, 3).toSorted()).toEqual([
        'scripts.step:workspace.tool.t3',
        'scripts.step:workspace.tool.tools',
      ]);
      expect(removalRun.slice(3)).toEqual(['scripts.step:workspace.tool.clone']);
      say(`removal plan: ${removal.plan.changes.map((c) => c.detail).join('; ')}`);
      success(await cli(`apply --yes --digest ${removal.digest}`));
      success(await guest.run('test ! -e home/work/tool'));
      expect(await trusted('tool')).toBe(0);
      expect(success(await guest.run(jqInstalled))).toContain('1.7.1');
      expect(await projects()).toEqual(projectsBefore);
      expect(success(await guest.run(site))).toBe(siteBefore);
      say('tool removed: no checkout, no mise trust, no T3 Code project; jq 1.7.1 still installed');
      const repeated = appliedSchema.parse(JSON.parse(success(await cli('apply --yes'))));
      expect(repeated.record.operations.length).toBeGreaterThan(0);
      for (const op of repeated.record.operations) {
        expect(op).toMatchObject({
          detail: expect.stringMatching(
            /^(already holds|workspace\.tool\.clone is already absent)/u,
          ),
          status: 'completed',
        });
      }
      expect(await projects()).toEqual(projectsBefore);
      say(
        `second apply: ${repeated.record.operations.map((op) => `${op.id} ${op.detail}`).join('; ')}`,
      );
      // Once every Node applied the absence, null keeps the entry withdrawn.
      declare(withdrawn('tool'), withdrawn('site'));
      await expect.poll(runOf, wait).toEqual([]);
      say('absent tool replaced with null: nothing to plan');

      // Three more workspaces of one remote, each with what blocks one down: an unpushed commit,
      // an ignored file, and a T3 Code project with a thread.
      const extras = ['busy', 'junk', 'kept'];
      declare(
        withdrawn('tool'),
        withdrawn('site'),
        ...extras.map((name) => entryOf(name, 'extra')),
      );
      await expect.poll(runOf, wait).toEqual(ids(extras));
      const placing = await plan();
      success(await cli(`apply --yes --digest ${placing.digest}`));
      expect((await projects()).map((p) => p.workspaceRoot)).toEqual([
        'work',
        'work/busy',
        'work/junk',
        'work/kept',
        'work/site',
      ]);
      success(
        await guest.run(
          `${git} -C home/work/kept commit -q --allow-empty -m local-work && echo debug > home/work/junk/debug.log`,
        ),
      );
      const thread = success(
        await asAccount(
          'cd "$HOME" && timeout 60 t3 thread start --provider codex --model gpt-5 --title proof work/busy hello',
        ),
      ).trim();
      const threads = async () =>
        success(await asAccount('cd "$HOME/work/busy" && t3 thread list --json'));
      expect(await threads()).toContain(thread);
      const keptHead = success(await guest.run('git -C home/work/kept rev-parse HEAD'));
      say(
        `blockers: kept has an unpushed commit, junk an ignored debug.log, busy thread ${thread}`,
      );

      declare(
        withdrawn('tool'),
        withdrawn('site'),
        ...extras.map((name) => entryOf(name, 'extra', 'absent')),
      );
      await expect.poll(runOf, wait).toEqual([...reads(extras), ...ids(extras)].toSorted());
      const blocked = await plan();
      const refused = await cli(`apply --yes --digest ${blocked.digest}`);
      expect(refused.code, refused.stdout).not.toBe(0);
      const activity = activitySchema.parse(
        JSON.parse(success(await hub('activity', 'node-a', '--limit', '500'))),
      );
      const outcome = (subject: string) =>
        activity.findLast(
          (e) =>
            e.source === 'operator' &&
            e.subject === subject &&
            ['completed', 'failed', 'interrupted', 'skipped'].includes(e.event),
        );
      const outcomes = Object.fromEntries(
        ids(extras).map((id) => [id.slice('scripts.step:workspace.'.length), outcome(id)?.event]),
      );
      expect(outcomes).toEqual({
        'busy.clone': 'skipped',
        'busy.t3': 'failed',
        'busy.tools': 'completed',
        'junk.clone': 'failed',
        'junk.t3': 'completed',
        'junk.tools': 'completed',
        'kept.clone': 'failed',
        'kept.t3': 'completed',
        'kept.tools': 'completed',
      });
      for (const id of ['busy.t3', 'junk.clone', 'kept.clone']) {
        say(`${id} ${outcomes[id]}: ${outcome(`scripts.step:workspace.${id}`)?.reason ?? ''}`);
      }
      expect(success(await guest.run('git -C home/work/kept rev-parse HEAD'))).toBe(keptHead);
      expect(success(await guest.run('git -C home/work/kept log -1 --format=%s')).trim()).toBe(
        'local-work',
      );
      success(await guest.run('test -s home/work/junk/debug.log && test -d home/work/busy/.git'));
      expect(await threads()).toContain(thread);
      expect((await projects()).map((p) => p.workspaceRoot)).toEqual([
        'work',
        'work/busy',
        'work/site',
      ]);
      say(
        'refused: kept keeps its commit, junk its ignored file, busy its project, thread and checkout',
      );
    } finally {
      for (const end of ends.toReversed()) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- stop guest processes before the Hub.
        await end();
      }
      await guest.remove();
    }
  },
  900000,
);
