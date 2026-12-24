import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { planAnswerSchema, runRecordSchema, stateAnswerSchema } from '@handspike/api/requests.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { skillExample } from 'handspike/skills/examples.js';
import { expect, onTestFinished, test } from 'vite-plus/test';
import { z } from 'zod';

import { status } from './index.js';
import type { Machine } from './index.js';
import { installMise, pairAndServe, uploadPrograms } from './nodes.js';
import { gatewayOf, guestOf, hubMain, hubServing, relayTo, runOnMac } from './shipped.js';
import type { CommandResult, OnEnd } from './shipped.js';

// The recipe skill's page on agent harnesses, applied to a Debian and a macOS Node whose accounts
// already use Claude Code and Codex. mise installs the current release of all five harnesses, and
// each real program says which MCP server it reads. The test replaces two values of the page: the
// server's address, with one on the guest's loopback where nothing listens, so that no harness
// calls out, and the plugin's repository, with one it makes on the guest.

const say = (line: string) => {
  console.info(`[harnesses] ${line}`);
};
const success = (result: CommandResult) => {
  expect(result.code, `${result.stderr} ${result.stdout}`).toBe(0);
  return result.stdout;
};
const example = skillExample('references/harnesses.md').files;
const page = (path: string) => example.get(path)!;
const wait = { interval: 2000, timeout: 240000 };
const ended = z.object({ outcome: z.literal('ended'), run: runRecordSchema });
const pluginList = z.array(
  z.looseObject({ enabled: z.boolean(), id: z.string(), version: z.string() }),
);

const plugin = 'sample@fleet-sample';
const option = { description: 'An option', title: 'Option', type: 'string' };
/** A plugin that its author disabled by default, with an option and a secret for a person to fill in. */
const manifest = {
  defaultEnabled: false,
  description: 'Sample',
  name: 'sample',
  userConfig: { greeting: option, phrase: { ...option, sensitive: true } },
  version: '1.0.0',
};
const savedOptions = { greeting: 'mine', phrase: 'synthetic-value' };
const firstUrl = 'http://127.0.0.1:9/mcp';
const secondUrl = 'http://127.0.0.1:9/mcp/v2';
const ownUrl = 'http://127.0.0.1:9/own';

const setting = (path: string, ...key: string[]) => `settings.key:${JSON.stringify([path, key])}`;
const claudeState = '~/.claude.json';
const claudeSettings = '~/.claude/settings.json';
const codexConfig = '~/.codex/config.toml';
const servers = [
  setting(claudeState, 'mcpServers', 'docs'),
  setting(codexConfig, 'mcp_servers', 'docs'),
  setting('~/.config/opencode/opencode.json', 'mcp', 'servers', 'docs'),
  setting('~/.gemini/config/mcp_config.json', 'mcpServers', 'docs'),
  setting('~/.grok/config.toml', 'mcp_servers', 'docs'),
];
const settings = [
  setting(claudeSettings, 'env', 'DISABLE_AUTOUPDATER'),
  setting(claudeSettings, 'permissions', 'deny'),
  setting(codexConfig, 'check_for_update_on_startup'),
  setting('~/.config/opencode/opencode.json', 'update'),
  setting('~/.grok/config.toml', 'cli', 'auto_update'),
];
const packages = ['antigravity-cli', 'claude', 'codex', 'grok', 'opencode'].map(
  (name) => `packages.item:mise:${name}`,
);
const marketplace =
  'files.file:~/.local/share/fleet-plugins/sample/.claude-plugin/marketplace.json';
const install = 'scripts.step:sample-plugin.install';

test.runIf(process.env.HANDSPIKE_RIG === '1')(
  'the skill example gives five agent harnesses their settings and an MCP server, and Claude Code a pinned plugin, on a Debian and a macOS Node',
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
    const scratch = makeScratchDirectory('harnesses-rig');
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
    write('layers/base/packages.yaml', `inventory: false\n${page('layers/base/packages.yaml')}`);
    const serverAt = (url: string) => {
      write('layers/base/variables.yaml', `docs-server:\n  url: ${url}\n`);
    };
    serverAt(firstUrl);
    const address = gatewayOf(linux);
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
      const guest = guestOf(machine, rig.knownHostsFile, 'handspike-harnesses', onEnd);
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
      success(
        await guest.run(
          [
            'mkdir -p home/.claude home/.codex',
            `printf '%s' '{"mcpServers":{"own":{"type":"http","url":"${ownUrl}"}}}' > home/.claude.json`,
            `printf '%s' '{"theme":"dark","permissions":{"deny":["WebSearch"]}}' > home/.claude/settings.json`,
            String.raw`printf '# mine\n[mcp_servers.own]\nurl = "${ownUrl}"\n' > home/.codex/config.toml`,
          ].join(' && '),
        ),
      );
      // Two commits of one plugin version.
      const made = success(
        await guest.run(
          [
            'mkdir -p sample/.claude-plugin sample/skills/hello && cd sample && git init -q',
            'commit() { git add -A && git -c user.name=user -c user.email=user@example.com commit -qm "$1" && git rev-parse HEAD; }',
            `echo '${JSON.stringify(manifest)}' > .claude-plugin/plugin.json`,
            String.raw`printf -- '---\nname: hello\ndescription: Say hello\n---\none\n' > skills/hello/SKILL.md`,
            'commit one && echo two >> skills/hello/SKILL.md && commit two && pwd',
          ].join('\n'),
        ),
      );
      const [first, second, repository] = made.trim().split('\n') as [string, string, string];
      const pin = (commit: string, state: 'present' | 'absent' = 'present') => {
        const recipes = page('layers/base/recipes.yaml');
        const uses = recipes
          .slice(recipes.indexOf('\nuse:\n') + 1)
          .replace('https://example.com/org/sample.git', `file://${repository}`)
          .replace('0123456789abcdef0123456789abcdef01234567', commit)
          .replace('recipe: claude-plugin\n', `recipe: claude-plugin\n    state: ${state}\n`);
        expect(uses).toContain(commit);
        expect(uses).toContain(`state: ${state}`);
        write(`layers/host-${name}/recipes.yaml`, uses);
      };
      pin(first);
      await uploadPrograms(guest, machine, scratch);
      const relay = await relayTo(address, serving.port, onEnd);
      await pairAndServe(guest, relay.origin, name, (code) => hub('approve', name, '--code', code));

      /** Runs `script` in the account's home, with the harnesses on its path. */
      const inHome = async (script: string) =>
        success(
          await guest.run(
            `cd home && export HOME="$PWD" PATH="$PWD/.local/share/mise/shims:/usr/bin:/bin" && ${script}`,
          ),
        );
      const plan = async () => {
        const answer = planAnswerSchema.parse(
          JSON.parse(success(await hub('plan', name, '--fleet', checkout))),
        );
        if (answer.outcome !== 'planned') {
          throw new Error(`No plan for ${name}: ${JSON.stringify(answer)}`);
        }
        return answer.plan;
      };
      /** What the plan runs, with any held work named apart. */
      const planned = async () => {
        const { held, run } = await plan();
        return [
          ...run.map(({ operation }) => operation.id),
          ...held.map((each) => `held ${JSON.stringify(each)}`),
        ].toSorted();
      };
      const drift = async () =>
        stateAnswerSchema
          .parse(
            JSON.parse(
              success(await guest.run('HOME="$PWD/home" ./handspike state --format json')),
            ),
          )
          .drift?.things.map(({ outcome, thing }) => `${thing} ${outcome}`)
          .toSorted();
      const checkedAt = async () =>
        Date.parse(
          stateAnswerSchema.parse(
            JSON.parse(
              success(await guest.run('HOME="$PWD/home" ./handspike state --format json')),
            ),
          ).drift!.checkedAt,
        );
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
      /** What each harness says about its `docs` server. */
      const reports = async (): Promise<Record<string, string>> => ({
        antigravity: await inHome('agy mcp list'),
        claude: await inHome('claude mcp get docs 2>&1 || true'),
        codex: await inHome('codex mcp get docs --json 2>&1 || true'),
        grok: await inHome('grok mcp list'),
        opencode: await inHome('opencode debug config --standalone'),
      });
      const readsServer = async (url: string) => {
        for (const [harness, text] of Object.entries(await reports())) {
          expect(text, harness).toMatch(new RegExp(`${url}(?![\\w/])`, 'u'));
        }
      };
      const plugins = async () =>
        pluginList
          .parse(JSON.parse(await inHome('claude plugin list --json')))
          .filter(({ id }) => id === plugin)
          .map(({ enabled, version }) => ({ enabled, version }));
      const skillText = async () =>
        (await inHome('cat .claude/plugins/cache/fleet-sample/sample/*/skills/hello/SKILL.md'))
          .trim()
          .split('\n')
          .at(-1);
      /** The options a person saved for the plugin, the secret one included. */
      const optionsStay = async () => {
        const read = z.looseObject({
          pluginConfigs: z.record(z.string(), z.looseObject({ options: z.unknown() })),
        });
        const { pluginConfigs } = read.parse(JSON.parse(await inHome('cat .claude/settings.json')));
        expect(pluginConfigs[plugin]?.options).toMatchObject({ greeting: savedOptions.greeting });
        expect(await inHome('cat .claude/.credentials.json')).toContain(savedOptions.phrase);
      };
      /** The account's own settings and servers, which no apply may change. */
      const ownStays = async () => {
        const settingsText = await inHome('cat .claude/settings.json');
        expect(JSON.parse(settingsText)).toMatchObject({ theme: 'dark' });
        expect(settingsText).toContain('WebSearch');
        expect(await inHome('claude mcp get own 2>&1 || true')).toContain(ownUrl);
        expect(await inHome('codex mcp get own --json')).toContain(ownUrl);
        expect(await inHome('cat .codex/config.toml')).toContain('# mine');
      };
      return {
        apply,
        checkedAt,
        drift,
        first,
        inHome,
        name,
        optionsStay,
        ownStays,
        pin,
        planned,
        plugins,
        readsServer,
        reports,
        second,
        settled,
        skillText,
      };
    };
    type Node = Awaited<ReturnType<typeof prepare>>;

    const nodes = [await prepare('node-a', linux), await prepare('node-b', macos)];
    // The Nodes share no file on a guest, so both prove a stage at once.
    const each = (prove: (node: Node) => Promise<void>) => Promise.all(nodes.map(prove));

    await each(async (node) => {
      const { apply, inHome, name, ownStays, planned, plugins, readsServer, settled, skillText } =
        node;
      const everything = [...packages, ...servers, ...settings, marketplace, install].toSorted();
      await expect.poll(planned, wait).toEqual(everything);
      await apply();
      await settled();
      say(`${name}: one apply completed ${everything.length} operations, and a second had none`);

      await readsServer(firstUrl);
      await ownStays();
      expect(await plugins()).toEqual([{ enabled: true, version: '1.0.0' }]);
      expect(await skillText()).toBe('one');
      const versions = await inHome(
        'for p in claude codex opencode grok agy; do printf "%s " "$p"; "$p" --version | head -n 1; done',
      );
      say(`${name}: all five read the server: ${versions.trim().replaceAll('\n', ', ')}`);
    });

    await each(async (node) => {
      const { apply, checkedAt, drift, inHome, name, ownStays, planned, plugins, settled } = node;
      await inHome(
        `printf '%s' '${JSON.stringify(savedOptions)}' | claude plugin configure ${plugin} --values-stdin`,
      );
      await node.optionsStay();
      // What a person adds with the harness's own command is nobody's drift.
      await inHome(`claude mcp add --scope user --transport http added ${ownUrl}`);
      const seen = await checkedAt();
      await expect.poll(checkedAt, wait).toBeGreaterThan(seen + 15000);
      await settled();

      await inHome(
        [
          `codex mcp add docs --url ${ownUrl}`,
          'sed "s/check_for_update_on_startup = false/check_for_update_on_startup = true/" .codex/config.toml > .codex/new',
          'cat .codex/new > .codex/config.toml && rm .codex/new',
          'claude plugin disable --scope user sample@fleet-sample',
          `sed 's/"DISABLE_AUTOUPDATER": *"1"/"DISABLE_AUTOUPDATER": "0"/' .claude/settings.json > .claude/new`,
          'cat .claude/new > .claude/settings.json && rm .claude/new',
        ].join(' && '),
      );
      const edited = [servers[1]!, settings[0]!, settings[2]!, install].toSorted();
      await expect.poll(drift, wait).toEqual(edited.map((thing) => `${thing} drifted`));
      await expect.poll(planned, wait).toEqual(edited);
      await apply();
      await settled();
      await node.readsServer(firstUrl);
      await ownStays();
      await node.optionsStay();
      expect(await plugins()).toEqual([{ enabled: true, version: '1.0.0' }]);
      expect(await inHome('claude mcp get added 2>&1 || true')).toContain(ownUrl);
      say(`${name}: a server someone added is not drift, and one apply corrected 4 outside edits`);
    });

    serverAt(secondUrl);
    for (const { pin, second } of nodes) {
      pin(second);
    }
    await each(async (node) => {
      const { apply, name, ownStays, planned, plugins, readsServer, settled, skillText } = node;
      await expect.poll(planned, wait).toEqual([...servers, marketplace, install].toSorted());
      await apply();
      await settled();
      await readsServer(secondUrl);
      await ownStays();
      expect(await plugins()).toEqual([{ enabled: true, version: '1.0.0' }]);
      expect(await skillText()).toBe('two');
      await node.optionsStay();
      say(
        `${name}: the new address reached all five, and the plugin moved to a new commit with its saved options`,
      );
    });

    const withoutServers = page('layers/base/keys.yaml').slice(
      0,
      page('layers/base/keys.yaml').indexOf('claude-docs:'),
    );
    write('layers/base/keys.yaml', withoutServers);
    for (const { pin, second } of nodes) {
      pin(second, 'absent');
    }
    await each(async (node) => {
      const { apply, inHome, name, ownStays, planned, plugins, reports } = node;
      await expect.poll(planned, wait).toEqual([...servers, install].toSorted());
      await apply();
      // An absent step is checked at every apply until its declaration goes.
      await expect.poll(planned, wait).toEqual([install]);
      for (const [harness, text] of Object.entries(await reports())) {
        expect(text, harness).not.toContain(secondUrl);
      }
      expect(await plugins()).toEqual([]);
      expect(await inHome('claude plugin marketplace list --json')).not.toContain('fleet-sample');
      await ownStays();
      say(`${name}: the server left all five harnesses, and the plugin left Claude Code`);
    });

    // The second apply of the page's removal: both uses go, and the marketplace file is absent.
    const recipes = page('layers/base/recipes.yaml');
    write('layers/base/recipes.yaml', recipes.slice(0, recipes.indexOf('  sample-marketplace:')));
    write(
      'layers/base/files.yaml',
      `"${marketplace.slice('files.file:'.length)}": {state: absent}\n`,
    );
    for (const { name } of nodes) {
      rmSync(join(checkout, `layers/host-${name}/recipes.yaml`));
    }
    await each(async ({ apply, inHome, name, ownStays, planned, settled }) => {
      await expect.poll(planned, wait).toEqual([marketplace]);
      await apply();
      await settled();
      expect(await inHome('find .local/share/fleet-plugins -type f')).toBe('');
      await ownStays();
      say(`${name}: the marketplace file is gone, and nothing is left to do`);
    });
  },
  1200000,
);
