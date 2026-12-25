import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { planAnswerSchema, runRecordSchema, stateAnswerSchema } from '@handspike/api/requests.js';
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

// The recipe skill's page on agent skills and instructions files, applied to a Debian and a macOS
// Node whose accounts have skills of their own. The test replaces the address and the commit of the
// page's repository with those of one it makes on the guest. Claude Code, OpenCode and Grok send
// their prompts to a server of the test's. Codex prints its own, which names the file of each skill,
// and the test reads those files. So the proof covers what each real program gives its model. No
// harness signs in. Antigravity shows its skills only after a
// sign-in, so for it the proof reads the files in place.

const say = (line: string) => {
  console.info(`[agent skills] ${line}`);
};
const success = (result: CommandResult) => {
  expect(result.code, `${result.stderr} ${result.stdout}`).toBe(0);
  return result.stdout;
};
const example = skillExample('references/agent-skills.md').files;
const page = (path: string) => example.get(path)!;
/** Replaces `from`, which the page must hold, so a change to the page cannot turn an edit off. */
const edited = (text: string, from: string, to: string) => {
  expect(text).toContain(from);
  return text.replace(from, to);
};
const wait = { interval: 2000, timeout: 240000 };
const ended = z.object({ outcome: z.literal('ended'), run: runRecordSchema });

const checkoutStep = 'scripts.step:community.checkout';
const file = (path: string) => `files.file:~/${path}`;
const link = (path: string) => `files.link:~/${path}`;
const both = (skill: string) => [`.agents/skills/${skill}`, `.claude/skills/${skill}`];
const own = '.local/share/fleet-skills/own';
const community = '.local/share/fleet-skills/community';
const instructions = [
  '.claude/CLAUDE.md',
  '.codex/AGENTS.md',
  '.config/opencode/AGENTS.md',
  '.gemini/GEMINI.md',
  '.grok/AGENTS.md',
];
const everything = [
  ...['claude', 'codex', 'grok', 'opencode'].map((name) => `packages.item:mise:${name}`),
  checkoutStep,
  ...instructions.map(file),
  ...['claude-commits/SKILL.md', 'release-notes/SKILL.md', 'release-notes/references/style.md'].map(
    (path) => file(`${own}/${path}`),
  ),
  ...[...both('incident'), ...both('release-notes'), ...both('review')].map(link),
  link('.claude/skills/claude-commits'),
  ...[
    ['~/.config/opencode/opencode.json', ['permissions']],
    ['~/.grok/config.toml', ['compat', 'claude', 'agents']],
    ['~/.grok/config.toml', ['compat', 'claude', 'skills']],
  ].map((key) => `settings.key:${JSON.stringify(key)}`),
].toSorted();

const harnesses = ['claude', 'codex', 'grok', 'opencode'] as const;
type Harness = (typeof harnesses)[number];

/** A text that a harness's prompt holds when it loaded the skill or the rule. */
const signs = {
  claudeRule: 'Never add a co-author line to a commit.',
  claudeSkill: 'Use when committing from Claude Code.',
  incident: 'Use when a service is down.',
  mine: 'Use the skill that the account made.',
  ownSkill: 'Use when writing the release notes of a version.',
  review: 'Use when reviewing, first edition.',
  reviewMoved: 'Use when reviewing, second edition.',
  sharedRule: 'Say what changed, then why.',
  sharedRuleMoved: 'Say why, then what changed.',
  workRule: 'Name the ticket in every commit.',
};
type Sign = keyof typeof signs;
const forClaude: Sign[] = ['claudeRule', 'claudeSkill'];

const skillText = (name: string, description: string) =>
  String.raw`---\nname: ${name}\ndescription: ${description}\n---\n\nBody\n`;

/**
 * The files of the skills that a Codex prompt lists. Codex names each skill and its file, the file
 * below a root that it lists first, and leaves the description out.
 */
function codexSkills(prompt: string): string[] {
  const roots = new Map(
    [...prompt.matchAll(/- `(r\d+)` = `([^`]+)`/gu)].map(([, root, path]) => [root, path]),
  );
  return [...prompt.matchAll(/\(file: ([^)]+\/SKILL\.md)\)/gu)].map(([, path]) =>
    path!.replace(/^r\d+(?=\/)/u, (root) => roots.get(root) ?? root),
  );
}

test.runIf(process.env.HANDSPIKE_RIG === '1')(
  'the skill example gives agent harnesses their skills and instructions files, some of them for Claude Code alone, on a Debian and a macOS Node',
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
    const scratch = makeScratchDirectory('agent-skills-rig');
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
    write(
      'layers/base/packages.yaml',
      `inventory: false\nitems:\n${harnesses.map((name) => `  - {manager: mise, name: ${name}, version: latest}\n`).join('')}`,
    );
    const address = gatewayOf(linux);
    // Stands in for the model's service: it keeps each prompt by the path it came to, and refuses.
    const prompts = new Map<string, string>();
    const model = Bun.serve({
      async fetch(request) {
        if (request.method === 'GET') {
          return Response.json({ data: [{ id: 'probe', object: 'model' }], object: 'list' });
        }
        const from = new URL(request.url).pathname.split('/').slice(1, 3).join('/');
        prompts.set(from, `${prompts.get(from) ?? ''}${await request.text()}`);
        return Response.json(
          { error: { message: 'probe', type: 'invalid_request_error' } },
          { status: 400 },
        );
      },
      hostname: address,
      port: 0,
    });
    onEnd(() => model.stop(true));
    const serving = hubServing(database, address, onEnd);
    for (const [name, os] of [
      ['node-a', 'debian'],
      ['node-b', 'darwin'],
    ] as const) {
      write(
        `fleet/hosts/${name}.yaml`,
        `name: ${name}\nos: ${os}\ncheckInInterval: 10\ngrants: [apply]\ntags: [work]\n`,
      );
    }
    await serving.start(['bun', hubMain], ['--fleet', checkout]);

    /** One Node of the proof: its guest prepared as an account in use, and paired. */
    const prepare = async (name: string, machine: Machine) => {
      const guest = guestOf(machine, rig.knownHostsFile, 'handspike-agent-skills', onEnd);
      success(await guest.reset());
      onEnd(async () => {
        await guest.remove();
      });
      if ((await guest.run('command -v git')).code !== 0) {
        expect(machine.kind, 'the macOS image ships git').toBe('linux');
        success(
          await guest.run(
            'sudo -S -p "" sh -c "DEBIAN_FRONTEND=noninteractive apt-get -qq update && DEBIAN_FRONTEND=noninteractive apt-get -qq install -y git >/dev/null"',
            Bun.file(machine.passwordFile),
          ),
        );
      }
      await installMise(guest, machine);
      const service = (harness: Harness) =>
        `http://${address}:${String(model.port)}/${name}/${harness}`;
      const openCode = JSON.stringify({
        model: 'probe/m',
        provider: {
          probe: {
            models: { m: { name: 'm' } },
            npm: '@ai-sdk/openai-compatible',
            options: { apiKey: 'none', baseURL: `${service('opencode')}/v1` },
          },
        },
      });
      // Skills and settings of the account's own, and a folder where the page wants a link.
      success(
        await guest.run(
          [
            'mkdir -p work home/.config/opencode home/.grok home/.agents/skills/mine home/.claude/skills/mine home/.claude/skills/review',
            `printf -- '${skillText('mine', signs.mine)}' | tee home/.agents/skills/mine/SKILL.md > home/.claude/skills/mine/SKILL.md`,
            'echo made-by-hand > home/.claude/skills/review/notes',
            `printf '%s' '${openCode}' > home/.config/opencode/opencode.json`,
            String.raw`printf '[model.probe]\nmodel = "probe"\nbase_url = "${service('grok')}/v1"\napi_key = "none"\n' > home/.grok/config.toml`,
          ].join(' && '),
        ),
      );
      const made = success(
        await guest.run(
          [
            'mkdir -p skills/skills/review skills/skills/incident && cd skills && git init -q',
            'commit() { git add -A && git -c user.name=user -c user.email=user@example.com commit -qm "$1" && git rev-parse HEAD; }',
            `printf -- '${skillText('incident', signs.incident)}' > skills/incident/SKILL.md`,
            `printf -- '${skillText('review', signs.review)}' > skills/review/SKILL.md`,
            `commit one && printf -- '${skillText('review', signs.reviewMoved)}' > skills/review/SKILL.md && commit two && pwd`,
          ].join('\n'),
        ),
      );
      const [first, second, repository] = made.trim().split('\n') as [string, string, string];
      const pin = (commit: string, state: 'present' | 'absent' = 'present') => {
        write(
          `layers/host-${name}/recipes.yaml`,
          `use:\n  community:\n    recipe: pinned-repository\n    state: ${state}\n    with: {name: community, remote: "file://${repository}", commit: ${commit}}\n`,
        );
      };
      pin(first);
      await uploadPrograms(guest, machine, scratch);
      const relay = await relayTo(address, serving.port, onEnd);
      await pairAndServe(guest, relay.origin, name, (code) => hub('approve', name, '--code', code));

      const inHome = async (script: string) => success(await guest.run(`cd home && ${script}`));
      const plan = async () => {
        const answer = planAnswerSchema.parse(
          JSON.parse(success(await hub('plan', name, '--fleet', checkout))),
        );
        if (answer.outcome !== 'planned') {
          throw new Error(`No plan for ${name}: ${JSON.stringify(answer)}`);
        }
        return answer.plan;
      };
      /** What the plan runs, with held work and work it cannot apply named apart. */
      const planned = async () => {
        const { cannotApply, held, run } = await plan();
        return [
          ...run.map(({ operation }) => operation.id),
          ...held.map((each) => `held ${JSON.stringify(each)}`),
          ...cannotApply.map((each) => `cannot ${JSON.stringify(each)}`),
        ].toSorted();
      };
      const lastDrift = async () =>
        stateAnswerSchema.parse(
          JSON.parse(success(await guest.run('HOME="$PWD/home" ./handspike state --format json'))),
        ).drift;
      const drift = async () =>
        (await lastDrift())?.things.map(({ outcome, thing }) => `${thing} ${outcome}`).toSorted();
      const checkedAt = async () => Date.parse((await lastDrift())!.checkedAt);
      const apply = async () => {
        const { run } = ended.parse(JSON.parse(success(await hub('apply', name, '--yes'))));
        expect(run.operations.filter((op) => op.status !== 'completed')).toEqual([]);
      };
      const settled = async () => {
        await expect.poll(planned, wait).toEqual([]);
        await expect.poll(drift, wait).toEqual([]);
        expect(JSON.parse(success(await hub('apply', name, '--yes')))).toMatchObject({
          outcome: 'nothing-to-do',
        });
      };

      const commands: Record<Harness, string> = {
        claude: `ANTHROPIC_API_KEY=none ANTHROPIC_BASE_URL=${service('claude')} claude -p hi`,
        codex: 'codex debug prompt-input hi',
        grok: 'grok -p hi -m probe',
        opencode: 'opencode run --standalone hi',
      };
      /** What `harness` gives its model in a new session, started outside the home folder's files. */
      const prompt = async (harness: Harness) => {
        prompts.delete(`${name}/${harness}`);
        const ran = await guest.run(
          `H="$PWD/home" && cd work && env -i HOME="$H" TERM=dumb PATH="$H/.local/share/mise/shims:/usr/bin:/bin" /bin/sh -c '${commands[harness]}'`,
        );
        const text = harness === 'codex' ? ran.stdout : prompts.get(`${name}/${harness}`);
        if (!text) {
          throw new Error(`${name}: ${harness} gave no prompt: ${ran.stdout} ${ran.stderr}`);
        }
        if (harness !== 'codex') {
          return text;
        }
        const listed = codexSkills(text);
        expect(listed, `${name}: the skills Codex lists`).not.toEqual([]);
        return `${text}${success(await guest.run(`cat ${listed.map(shellWord).join(' ')}`))}`;
      };
      /** Proves that each harness loads `shared`, and Claude Code alone `claudeOnly`, and no more. */
      const loads = async (shared: Sign[], claudeOnly: Sign[]) => {
        const found = await Promise.all(
          harnesses.map(async (harness) => {
            const text = await prompt(harness);
            return [
              harness,
              (Object.keys(signs) as Sign[]).filter((sign) => text.includes(signs[sign])),
            ] as const;
          }),
        );
        const sorted = (list: Sign[]) => list.toSorted();
        expect(
          Object.fromEntries(found.map(([harness, list]) => [harness, sorted([...list])])),
        ).toEqual({
          claude: sorted([...shared, ...claudeOnly]),
          codex: sorted(shared),
          grok: sorted(shared),
          opencode: sorted(shared),
        });
      };
      return {
        apply,
        checkedAt,
        drift,
        first,
        inHome,
        loads,
        name,
        pin,
        plan,
        planned,
        second,
        settled,
      };
    };
    type Node = Awaited<ReturnType<typeof prepare>>;

    const nodes = [await prepare('node-a', linux), await prepare('node-b', macos)];
    // The Nodes share no file on a guest, so both prove a stage at once.
    const each = (prove: (node: Node) => Promise<void>) => Promise.all(nodes.map(prove));

    await each(async (node) => {
      const { apply, inHome, loads, name, plan, planned, settled } = node;
      // A folder that someone made is in the way of one link, and the plan leaves it alone.
      await expect
        .poll(async () => (await plan()).cannotApply.map((row) => JSON.stringify(row)), wait)
        .toEqual([expect.stringContaining('a directory is at ~/.claude/skills/review')]);
      expect(await inHome('cat .claude/skills/review/notes')).toBe('made-by-hand\n');
      await inHome('mv .claude/skills/review .claude/skills/kept');
      await expect.poll(planned, wait).toEqual(everything);
      await apply();
      await settled();
      say(`${name}: one apply completed ${everything.length} operations, and a second had none`);

      await loads(
        ['incident', 'mine', 'ownSkill', 'review', 'sharedRule', 'workRule'],
        [...forClaude],
      );
      expect(await inHome('cat .claude/skills/release-notes/references/style.md')).toContain(
        'Start each line with a verb',
      );
      expect(await inHome('cat .agents/skills/review/SKILL.md .gemini/GEMINI.md')).toContain(
        signs.sharedRule,
      );
      const versions = await inHome(
        `for p in ${harnesses.join(' ')}; do printf "%s " "$p"; HOME="$PWD" PATH="$PWD/.local/share/mise/shims:/usr/bin:/bin" "$p" --version | head -n 1; done`,
      );
      say(
        `${name}: four harnesses load the shared skills and rules, and only Claude Code its own: ${versions.trim().replaceAll('\n', ', ')}`,
      );
    });

    await each(async (node) => {
      const { apply, checkedAt, drift, inHome, loads, name, planned, settled } = node;
      // What a person adds, in the shared folders or in the checkout, is nobody's drift.
      await inHome(
        `mkdir .agents/skills/added && cp .agents/skills/mine/SKILL.md .agents/skills/added/ && echo extra > ${community}/skills/review/extra`,
      );
      const seen = await checkedAt();
      await expect.poll(checkedAt, wait).toBeGreaterThan(seen + 15000);
      await settled();

      await inHome(
        [
          `echo edited >> ${community}/skills/review/SKILL.md`,
          `rm ${community}/skills/incident/SKILL.md`,
          'echo edited >> .codex/AGENTS.md',
          `echo edited >> ${own}/release-notes/references/style.md`,
          'rm .claude/skills/release-notes && ln -s /missing .claude/skills/release-notes',
        ].join(' && '),
      );
      const changed = [
        checkoutStep,
        file('.codex/AGENTS.md'),
        file(`${own}/release-notes/references/style.md`),
        link('.claude/skills/release-notes'),
      ].toSorted();
      await expect.poll(drift, wait).toEqual(changed.map((thing) => `${thing} drifted`));
      await expect.poll(planned, wait).toEqual(changed);
      await apply();
      await settled();
      await loads(
        ['incident', 'mine', 'ownSkill', 'review', 'sharedRule', 'workRule'],
        [...forClaude],
      );
      expect(
        await inHome(`cat ${community}/skills/review/extra .agents/skills/added/SKILL.md`),
      ).toContain('extra');
      say(`${name}: outside edits showed as drift, one apply corrected them, and additions stayed`);
    });

    // A new commit, a rule with new text, and a nested file of the fleet's own skill.
    const rules = 'layers/base/variables.yaml';
    write(rules, edited(page(rules), signs.sharedRule, signs.sharedRuleMoved));
    write(`layers/base/files/${own}/release-notes/references/style.md`, 'Moved.\n');
    for (const { pin, second } of nodes) {
      pin(second);
    }
    await each(async ({ apply, inHome, loads, name, planned, settled }) => {
      await expect
        .poll(planned, wait)
        .toEqual(
          [
            checkoutStep,
            file(`${own}/release-notes/references/style.md`),
            ...instructions.map(file),
          ].toSorted(),
        );
      await apply();
      await settled();
      await loads(
        ['incident', 'mine', 'ownSkill', 'reviewMoved', 'sharedRuleMoved', 'workRule'],
        [...forClaude],
      );
      expect(await inHome('cat .agents/skills/release-notes/references/style.md')).toBe('Moved.\n');
      say(`${name}: a new commit, a changed rule and a changed nested file reached the harnesses`);
    });

    // As the page removes them: the uses go, their links are absent, and so is the repository.
    const recipes = page('layers/base/recipes.yaml');
    const from = recipes.indexOf('  review:\n');
    const to = recipes.indexOf('  release-notes:\n');
    const last = recipes.indexOf('  claude-commits:\n');
    expect(Math.min(from, to - from, last - to)).toBeGreaterThan(0);
    write('layers/base/recipes.yaml', recipes.slice(0, from) + recipes.slice(to, last));
    write('layers/tag-work/recipes.yaml', 'use: {}\n');
    write('layers/tag-work/variables.yaml', '{}\n');
    write(
      'layers/base/files/.claude/CLAUDE.md',
      edited(page('layers/base/files/.claude/CLAUDE.md'), `${signs.claudeRule}\n`, ''),
    );
    const gone = [...both('incident'), ...both('review'), '.claude/skills/claude-commits'];
    write(
      'layers/base/files.yaml',
      `${page('layers/base/files.yaml')}${gone.map((path) => `"~/${path}": {state: absent}\n`).join('')}`,
    );
    for (const { pin, second } of nodes) {
      pin(second, 'absent');
    }
    await each(async ({ apply, inHome, loads, name, planned }) => {
      await expect
        .poll(planned, wait)
        .toEqual([checkoutStep, ...[...instructions, ...gone].map(file)].toSorted());
      await apply();
      // An absent step is checked at every apply until its declaration goes.
      await expect.poll(planned, wait).toEqual([checkoutStep]);
      await loads(['mine', 'ownSkill', 'sharedRuleMoved'], []);
      expect(await inHome('ls .agents/skills .claude/skills .local/share/fleet-skills')).toBe(
        '.agents/skills:\nadded\nmine\nrelease-notes\n\n.claude/skills:\nkept\nmine\nrelease-notes\n\n.local/share/fleet-skills:\nown\n',
      );
      expect(await inHome('cat .claude/skills/kept/notes')).toBe('made-by-hand\n');
      say(
        `${name}: removed skills and withdrawn rules left every harness, and the account's own stayed`,
      );
    });
  },
  1200000,
);
