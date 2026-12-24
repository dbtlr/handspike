import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { planAnswerSchema, runRecordSchema, stateAnswerSchema } from '@handspike/api/requests.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { skillExample } from 'handspike/skills/examples.js';
import { expect, onTestFinished, test } from 'vite-plus/test';
import { z } from 'zod';

import { status } from './index.js';
import type { Machine } from './index.js';
import { pairAndServe, uploadPrograms } from './nodes.js';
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

// The recipe skill's page on shell startup files and Git settings, applied as it stands to a Debian
// and a macOS Node whose accounts already have startup files and a Git configuration of their own.
// Real login and interactive shells of zsh and bash, and the real Git, say what each Node loads.

const say = (line: string) => {
  console.info(`[shell and git] ${line}`);
};
const success = (result: CommandResult) => {
  expect(result.code, `${result.stderr} ${result.stdout}`).toBe(0);
  return result.stdout;
};
const example = skillExample('references/shell-and-git.md').files;
const wait = { interval: 2000, timeout: 180000 };
const ended = z.object({ outcome: z.literal('ended'), run: runRecordSchema });
const privateLine = 'export RIG_PRIVATE_LINE=placed-by-hand';

const fleetFiles = ['bashrc', 'login.sh', 'zshrc'].map(
  (name) => `files.file:~/.config/fleet-shell/${name}`,
);
const step = (name: string) => `scripts.step:${name}`;
const loadLines = (os: string) =>
  ['bash', 'bash-login', ...(os === 'darwin' ? ['bash-login-interactive'] : []), 'zsh', 'zsh-login']
    .map((entry) => step(`shell-file.${entry}.line`))
    .toSorted();
const gitKeys = ['default-branch', 'email', 'pull-rebase'].map((key) =>
  step(`git-config.${key}.set`),
);

/** Counts the files under `folder`, a word of the shell's, that hold `text`. */
const naming = (folder: string, text: string) =>
  `find ${folder} -type f -exec grep -la ${text} {} + | wc -l`;

test.runIf(process.env.HANDSPIKE_RIG === '1')(
  'the skill example builds shell startup files from three scopes and sets Git keys on a Debian and a macOS Node, beside what others wrote',
  async () => {
    const rig = await status({ stateDir: process.env.HANDSPIKE_RIG_STATE ?? '.scratch/test-rig' });
    const linux = rig?.machines.find((m) => m.kind === 'linux');
    const macos = rig?.machines.find((m) => m.kind === 'macos');
    if (!rig || !linux || !macos) {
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
    const scratch = makeScratchDirectory('shell-and-git-rig');
    const database = join(scratch, 'hub', 'hub.db');
    const checkout = join(scratch, 'fleet');
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(checkout, path)), { recursive: true });
      writeFileSync(join(checkout, path), text);
    };
    const hub = (...args: string[]) =>
      runOnMac(['bun', hubMain, 'node', ...args, '--database', database]);

    for (const [path, text] of example) {
      write(path, text);
    }
    write('layers/base/packages.yaml', 'inventory: false\nitems: []\n');
    const address = gatewayOf(linux);
    const serving = hubServing(database, address, onEnd);
    const host = (name: string, os: string, tags: string) => {
      write(
        `fleet/hosts/${name}.yaml`,
        `name: ${name}\nos: ${os}\ncheckInInterval: 10\ngrants: [apply]\ntags: [${tags}]\n`,
      );
    };
    host('node-a', 'debian', 'work');
    host('node-b', 'darwin', 'work');
    await serving.start(['bun', hubMain], ['--fleet', checkout]);

    /** One Node of the proof: its guest prepared as an account in use, and paired. */
    const prepare = async (name: string, os: string, machine: Machine) => {
      const guest = guestOf(machine, rig.knownHostsFile, 'handspike-shell-and-git', onEnd);
      success(await guest.reset());
      onEnd(async () => {
        await guest.remove();
      });
      if ((await guest.run('command -v git && command -v zsh')).code !== 0) {
        expect(machine.kind, 'the macOS image ships git and zsh').toBe('linux');
        success(
          await guest.run(
            'sudo -S -p "" sh -c "DEBIAN_FRONTEND=noninteractive apt-get -qq update && DEBIAN_FRONTEND=noninteractive apt-get -qq install -y git zsh >/dev/null"',
            Bun.file(machine.passwordFile),
          ),
        );
      }
      // Debian gives an account its own .profile and .bashrc. Both Nodes hold a line of the
      // account's in .zshrc, with no newline after it, and a Git configuration gh could have left.
      success(
        await guest.run(
          [
            'mkdir home',
            ...(os === 'debian' ? ['cp /etc/skel/.profile /etc/skel/.bashrc home/'] : []),
            `printf '%s' '${privateLine}' > home/.zshrc`,
            String.raw`printf '[credential "https://example.com"]\n\thelper =\n\thelper = !tool auth\n[pull]\n\trebase = true\n' > home/.gitconfig`,
          ].join(' && '),
        ),
      );
      await uploadPrograms(guest, machine, scratch);
      const relay = await relayTo(address, serving.port, onEnd);
      await pairAndServe(guest, relay.origin, name, (code) => hub('approve', name, '--code', code));

      const inHome = (script: string) => guest.run(`cd home && ${script}`);
      /** What `script` prints in a new shell of the account, with nothing in its environment. */
      const shell = async (program: 'bash' | 'zsh', flags: string, script: string) =>
        success(
          await inHome(
            `env -i HOME="$PWD" TERM=dumb PATH=/usr/bin:/bin /bin/${program} ${flags} '${script}' 2>/dev/null`,
          ),
        ).trim();
      const git = async (args: string) =>
        success(await inHome(`HOME="$PWD" git config --global ${args}`)).trim();
      const plan = async () => {
        const answer = planAnswerSchema.parse(
          JSON.parse(success(await hub('plan', name, '--fleet', checkout))),
        );
        if (answer.outcome !== 'planned') {
          throw new Error(`No plan for ${name}: ${JSON.stringify(answer)}`);
        }
        return answer.plan;
      };
      const planned = async () => (await plan()).run.map((o) => o.operation.id).toSorted();
      const push = async () => {
        const { run } = ended.parse(JSON.parse(success(await hub('apply', name, '--yes'))));
        expect(run.operations.filter((op) => op.status !== 'completed')).toEqual([]);
      };
      const apply = async () => {
        await push();
        await expect.poll(planned, wait).toEqual([]);
      };
      const lastDrift = async () =>
        stateAnswerSchema.parse(
          JSON.parse(success(await guest.run('HOME="$PWD/home" ./handspike state --format json'))),
        ).drift;
      const drift = async () =>
        (await lastDrift())?.things.map(({ outcome, thing }) => `${thing} ${outcome}`).toSorted();
      const checkedAt = async () => Date.parse((await lastDrift())!.checkedAt);
      return { apply, checkedAt, drift, git, guest, inHome, name, os, plan, planned, push, shell };
    };
    type Node = Awaited<ReturnType<typeof prepare>>;

    const settled = async ({ drift, name, planned }: Node) => {
      await expect.poll(drift, wait).toEqual([]);
      expect(await planned()).toEqual([]);
      expect(JSON.parse(success(await hub('apply', name, '--yes')))).toMatchObject({
        outcome: 'nothing-to-do',
      });
    };

    const prove = async (node: Node) => {
      const { apply, checkedAt, drift, git, inHome, name, os, plan, planned, shell } = node;

      // The first plan holds nothing, and one apply settles the example as the skill prints it.
      const everything = [...fleetFiles, ...loadLines(os), ...gitKeys].toSorted();
      await expect.poll(planned, wait).toEqual(everything);
      expect((await plan()).held).toEqual([]);
      await apply();
      await settled(node);
      say(`${name}: one apply completed ${everything.length} operations, and a second had none`);

      const scopesLoad = async (program: 'bash' | 'zsh') => {
        expect(await shell(program, '-lc', 'echo "$EDITOR $PATH"')).toMatch(
          /^vi .*\/home\/\.work\/bin:/u,
        );
        const aliases = await shell(program, '-ic', 'alias; echo "HISTSIZE $HISTSIZE"');
        expect(aliases).toContain('git status');
        expect(aliases).toContain(os === 'darwin' ? 'ls -G' : 'ls --color=auto');
        expect(aliases).toContain('HISTSIZE 50000');
      };
      await scopesLoad('zsh');
      await scopesLoad('bash');
      // A terminal on a Mac opens a login shell, which must load the interactive file too.
      expect(await shell('bash', '-lic', 'alias gs')).toContain('git status');
      expect(await shell('zsh', '-ic', 'echo "$RIG_PRIVATE_LINE"')).toBe('placed-by-hand');
      expect(await git('--get init.defaultBranch')).toBe('main');
      expect(await git('--get pull.rebase')).toBe('false');
      expect(await git('--get user.email')).toBe('user@example.com');
      expect(await git('--get-all credential.https://example.com.helper')).toBe('!tool auth');
      say(
        `${name}: login and interactive zsh and bash load all three scopes, and Git reads 3 keys`,
      );

      // Lines and keys that a tool adds are nobody's drift, and nothing plans to remove them.
      success(
        await inHome(
          'for f in .zshrc .bashrc .zprofile .profile; do echo "export TOOL_LINE=1" >> "$f"; done',
        ),
      );
      await git('tool.example added');
      // Two check-ins on, a drift check has run since the lines arrived.
      const seen = await checkedAt();
      await expect.poll(checkedAt, wait).toBeGreaterThan(seen + 15000);
      await settled(node);
      say(`${name}: a tool's own lines and Git key are not drift`);

      // An edit to the fleet's file, a removed load line and a changed Git key each are.
      success(
        await inHome(
          'echo "alias extra=true" >> .config/fleet-shell/zshrc && grep -v fleet-shell .bashrc > .bashrc.new && cat .bashrc.new > .bashrc && rm .bashrc.new',
        ),
      );
      await git('pull.rebase merges');
      const edited = [
        'files.file:~/.config/fleet-shell/zshrc',
        step('git-config.pull-rebase.set'),
        step('shell-file.bash.line'),
      ];
      await expect.poll(drift, wait).toEqual(edited.map((thing) => `${thing} drifted`));
      await expect.poll(planned, wait).toEqual(edited);
      await apply();
      await settled(node);
      expect(await shell('bash', '-ic', 'alias gs; echo "tool $TOOL_LINE"')).toMatch(
        /git status[^]*tool 1/u,
      );
      expect(await git('--get pull.rebase')).toBe('false');
      expect(await git('--get tool.example')).toBe('added');
      say(`${name}: 3 outside edits showed as drift, and one apply corrected them`);
    };
    const nodeA = await prepare('node-a', 'debian', linux);
    const nodeB = await prepare('node-b', 'darwin', macos);
    /** Runs `each` for one Node after the other, so their log lines stay in order. */
    const inTurn = async (each: (node: Node) => Promise<void>) => {
      await each(nodeA);
      await each(nodeB);
    };
    await inTurn(prove);

    // Each scope now records its turn. Then both Nodes lose the tag, and its piece with it.
    for (const scope of ['os-debian', 'os-darwin']) {
      write(
        `layers/${scope}/variables.yaml`,
        'shell:\n  login: {os: LOGIN="$EDITOR os"}\n  interactive: {os: \'RC="$HISTSIZE os"\'}\n',
      );
    }
    write(
      'layers/tag-work/variables.yaml',
      'shell:\n  login: {work: LOGIN="$LOGIN work"}\n  interactive: {work: \'RC="$RC work"\'}\n',
    );
    const loads = async ({ shell }: Node) => [
      await shell('zsh', '-lc', 'echo "$LOGIN"'),
      await shell('bash', '-lc', 'echo "$LOGIN"'),
      await shell('zsh', '-ic', 'echo "$RC"'),
      await shell('bash', '-ic', 'echo "$RC"'),
    ];
    await inTurn(async (node) => {
      await expect.poll(node.planned, wait).toEqual(fleetFiles);
      await node.apply();
      expect(await loads(node)).toEqual([
        'vi os work',
        'vi os work',
        '50000 os work',
        '50000 os work',
      ]);
    });
    say('both Nodes: every shell loads the base, OS and tag pieces in that order');

    host('node-a', 'debian', '');
    host('node-b', 'darwin', '');
    write(
      'layers/base/repeats.yaml',
      example
        .get('layers/base/repeats.yaml')!
        .replace('value: "false"}', 'value: "false", state: absent}'),
    );
    const withdrawn = [
      ...fleetFiles,
      // Withdrawn, so its check ends, and declared absent, so its down runs.
      step('git-config.email.set'),
      step('git-config.pull-rebase.set'),
    ];
    await inTurn(async (node) => {
      await expect.poll(node.planned, wait).toEqual(withdrawn);
      await node.push();
      expect(await loads(node)).toEqual(['vi os', 'vi os', '50000 os', '50000 os']);
      // The withdrawn key keeps its value, the absent one is gone, and nobody else's changed.
      expect((await node.git('--list --name-only')).split('\n').toSorted()).toEqual([
        'credential.https://example.com.helper',
        'credential.https://example.com.helper',
        'init.defaultbranch',
        'tool.example',
        'user.email',
      ]);
    });
    say('both Nodes: without the tag its piece is gone, and an absent Git key is removed');

    // The account's own line in a main file never reached the Agent's records or the Hub's, which
    // do name the fleet's file.
    await inTurn(async ({ guest }) => {
      expect(Number(success(await guest.run(naming('state', 'fleet-shell'))))).toBeGreaterThan(0);
      expect(Number(success(await guest.run(naming('state', 'placed-by-hand'))))).toBe(0);
    });
    const onHub = async (text: string) =>
      Number(
        success(await runOnMac(['/bin/sh', '-c', naming(shellWord(join(scratch, 'hub')), text)])),
      );
    expect(await onHub('fleet-shell')).toBeGreaterThan(0);
    expect(await onHub('placed-by-hand')).toBe(0);
    say('the private line in .zshrc is in no Agent or Hub record');
  },
  1200000,
);
