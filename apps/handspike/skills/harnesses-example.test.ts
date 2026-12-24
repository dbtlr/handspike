import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { hostSchema } from '@handspike/engine/fleet/schema.js';
import { compose } from '@handspike/engine/layers/compose.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, describe, expect, test } from 'vite-plus/test';

import { skillExample } from './examples.js';

// The plugin step of the skill's page on agent harnesses, run by the real Bash on records in the
// form Claude Code 2.1.357 writes. The rig proof runs the same step with the real Claude Code.

const example = skillExample('references/harnesses.md').files;
const commit = '0123456789abcdef0123456789abcdef01234567';
const other = 'f'.repeat(40);
const id = 'sample@fleet-sample';

let home = '';
beforeEach(() => {
  home = makeScratchDirectory('harnesses');
});

function put(path: string, text: string) {
  mkdirSync(dirname(join(home, path)), { recursive: true });
  writeFileSync(join(home, path), text);
}

async function composed(changes: Record<string, string> = {}) {
  const checkout = makeScratchDirectory('harnesses-fleet');
  for (const [path, text] of [...example, ...Object.entries(changes)]) {
    mkdirSync(dirname(join(checkout, path)), { recursive: true });
    writeFileSync(join(checkout, path), text);
  }
  return compose(checkout, hostSchema.parse({ name: 'node-a', os: 'debian', tags: ['work'] }));
}

async function run(body: 'check' | 'apply' | 'down') {
  const step = (await composed()).scripts.get('sample-plugin.install')!;
  return Bun.spawnSync(['/bin/bash', '--noprofile', '--norc', '-c', step[body]!], {
    cwd: home,
    env: {
      ...(step.inputs as Record<string, string>),
      HANDSPIKE_STATE: step.state,
      HOME: home,
      PATH: '/usr/bin:/bin',
    },
  }).exitCode;
}

const copy = (scope: string, gitCommitSha: string) => ({
  scope,
  ...(scope === 'project' ? { projectPath: '/srv/work' } : {}),
  installPath: `/home/user/.claude/plugins/cache/fleet-sample/sample/1.0.0`,
  version: '1.0.0',
  gitCommitSha,
  entryDeclarations: { strict: true, sourceIsExternal: true },
});
const records = (plugins: Record<string, unknown>, version = 2) => {
  put('.claude/plugins/installed_plugins.json', JSON.stringify({ version, plugins }, null, 2));
};
/** The files of the installed plugin, which its record does not prove. */
const installedCopy = () => {
  put('.claude/plugins/cache/fleet-sample/sample/1.0.0/plugin', '');
};
const enabled = (value: boolean) => {
  put('.claude/settings.json', JSON.stringify({ enabledPlugins: { [id]: value } }, null, 2));
};

describe('the plugin check', () => {
  beforeEach(installedCopy);

  test('is absent before Claude Code has any record', async () => {
    expect(await run('check')).toBe(1);
  });

  test.each([
    ['holds for the pinned commit', [copy('user', commit)], 0],
    ['is outdated for another commit', [copy('user', other)], 2],
    ['is absent when only a project has it', [copy('project', commit)], 1],
    [
      "does not take a project's commit for the account's",
      [copy('user', other), copy('project', commit)],
      2,
    ],
    [
      'finds the account copy after a project copy',
      [copy('project', other), copy('user', commit)],
      0,
    ],
  ])('%s', async (_name, copies, code) => {
    records({ 'other@example': [copy('user', commit)], [id]: copies });
    enabled(true);
    expect(await run('check')).toBe(code);
  });

  test('is absent when only another plugin is installed', async () => {
    records({ 'other@example': [copy('user', commit)] });
    enabled(true);
    expect(await run('check')).toBe(1);
  });

  test('is outdated for a plugin that someone disabled', async () => {
    records({ [id]: [copy('user', commit)] });
    enabled(false);
    expect(await run('check')).toBe(2);
  });

  test('is outdated when a failed download left the record without a copy', async () => {
    records({ [id]: [copy('user', commit)] });
    enabled(true);
    rmSync(join(home, '.claude/plugins/cache'), { recursive: true });
    expect(await run('check')).toBe(2);
  });

  test('fails on a record of another version', async () => {
    records({ [id]: [copy('user', commit)] }, 3);
    enabled(true);
    expect(await run('check')).toBe(3);
  });
});

describe('the plugin commands', () => {
  /** A `claude` on the mise path that notes its arguments and fails the command that `fails` names. */
  const claude = (fails = 'none') => {
    const program = '.local/share/mise/shims/claude';
    put(
      program,
      `#!/bin/sh\necho "$*" >> "$HOME/calls"\ncase "$*" in *"${fails}"*) exit 1 ;; esac\n`,
    );
    chmodSync(join(home, program), 0o755);
  };
  const calls = () => readFileSync(join(home, 'calls'), 'utf8').trim().split('\n');

  const installs = [
    `plugin marketplace add $HOME/.local/share/fleet-plugins/sample`,
    `plugin install ${id}`,
  ];
  const called = () => calls().map((call) => call.replace(home, '$HOME'));

  test('apply replaces the installed copy and never uninstalls', async () => {
    claude();
    enabled(true);
    put('.claude/plugins/cache/fleet-sample/sample/1.0.0/old', '');
    put('.claude/plugins/cache/fleet-other/other/1.0.0/kept', '');
    expect(await run('apply')).toBe(0);
    expect(called()).toEqual(installs);
    expect(readdirSync(join(home, '.claude/plugins/cache'))).toEqual(['fleet-other']);
  });

  test('apply enables a plugin that its author disabled by default', async () => {
    claude();
    enabled(false);
    expect(await run('apply')).toBe(0);
    expect(called()).toEqual([...installs, `plugin enable --scope user ${id}`]);
  });

  test('apply without Git stops before it touches the installed copy', async () => {
    claude();
    put('.claude/plugins/cache/fleet-sample/sample/1.0.0/old', '');
    put('.local/share/mise/shims/git', '#!/bin/sh\nexit 1\n');
    chmodSync(join(home, '.local/share/mise/shims/git'), 0o755);
    expect(await run('apply')).toBe(3);
    expect(existsSync(join(home, 'calls'))).toBe(false);
    expect(readdirSync(join(home, '.claude/plugins/cache'))).toEqual(['fleet-sample']);
  });

  test.each(['marketplace add', 'plugin install'])('apply fails when %s does', async (fails) => {
    claude(fails);
    expect(await run('apply')).not.toBe(0);
  });

  test('down keeps the marketplace when the plugin stays', async () => {
    claude('uninstall');
    expect(await run('down')).toBe(3);
    expect(calls()).toEqual([`plugin uninstall ${id}`]);
  });
});

test('scopes add permission rules and hooks to the lists of Claude Code', async () => {
  const hook = (command: string) =>
    `{matcher: Bash, hooks: [{type: command, command: ${command}}]}`;
  const { keys } = await composed({
    'layers/host-node-a/keys.yaml': `hooks:\n  value: [${hook('two')}]\n`,
    'layers/os-debian/keys.yaml': `hooks:\n  path: ~/.claude/settings.json\n  format: json\n  key: [hooks, PreToolUse]\n  hold: contain\n  value: [${hook('one')}]\n`,
  });
  expect(keys?.get('claude-deny')?.value).toEqual(['Read(./.env)', 'Read(./secrets/**)']);
  expect(keys?.get('hooks')?.value).toEqual(
    ['one', 'two'].map((command) => ({ matcher: 'Bash', hooks: [{ type: 'command', command }] })),
  );
});
