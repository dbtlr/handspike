import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { hostSchema } from '@handspike/engine/fleet/schema.js';
import { compose } from '@handspike/engine/layers/compose.js';
import { renderFiles } from '@handspike/engine/plan/files.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, describe, expect, test } from 'vite-plus/test';

import { skillExample } from './examples.js';

const example = skillExample('references/shell-and-git.md').files;

let home = '';
beforeEach(() => {
  home = makeScratchDirectory('shell-and-git');
});

const inHome = (path: string) => join(home, path);
const read = (path: string) => readFileSync(inHome(path), 'utf8');
function put(path: string, text: string) {
  mkdirSync(dirname(inHome(path)), { recursive: true });
  writeFileSync(inHome(path), text);
}

/** What a Node gets from the page's example, with `changes` to its files. */
async function node(os: 'darwin' | 'debian', tags: string[], changes: Record<string, string> = {}) {
  const checkout = makeScratchDirectory('shell-and-git-fleet');
  for (const [path, text] of [...example, ...Object.entries(changes)]) {
    mkdirSync(dirname(join(checkout, path)), { recursive: true });
    writeFileSync(join(checkout, path), text);
  }
  const composed = await compose(checkout, hostSchema.parse({ name: 'node-a', os, tags }));
  const files = await renderFiles(composed);
  const step = (name: string) => {
    const found = composed.scripts.get(name);
    if (!found) {
      throw new Error(`${name} is not in the example`);
    }
    return (body: 'check' | 'apply' | 'down') =>
      Bun.spawnSync(['/bin/bash', '--noprofile', '--norc', '-c', found[body] ?? 'exit 99'], {
        cwd: home,
        env: {
          ...(found.inputs as Record<string, string>),
          GIT_CONFIG_NOSYSTEM: '1',
          HANDSPIKE_STATE: found.state,
          HOME: home,
          PATH: '/usr/bin:/bin',
        },
      }).exitCode;
  };
  /** Writes the files and settles every step that loads one, as an apply does. */
  const apply = () => {
    for (const { content, path } of files) {
      put(path.slice(2), content ?? '');
    }
    for (const name of composed.scripts.keys()) {
      if (name.startsWith('shell-file.') && step(name)('check') !== 0) {
        expect(step(name)('apply')).toBe(0);
        expect(step(name)('check')).toBe(0);
      }
    }
  };
  return { apply, step };
}

/** Runs `script` in a real shell that starts from the test's home. */
const shell = (program: string, flags: string, script: string) =>
  Bun.spawnSync([program, flags, script], {
    env: { HOME: home, PATH: '/usr/bin:/bin' },
  })
    .stdout.toString()
    .trim();

const pieces = {
  'layers/os-debian/variables.yaml':
    'shell:\n  login: {os: LOGIN="$EDITOR os"}\n  interactive: {os: \'RC="$HISTSIZE os"\'}\n',
  'layers/tag-work/variables.yaml':
    'shell:\n  login: {work: LOGIN="$LOGIN work"}\n  interactive: {work: \'RC="$RC work"\'}\n',
};

describe.each(['zsh', 'bash'].filter((name) => existsSync(`/bin/${name}`)))('%s', (name) => {
  test('loads the base, OS and tag pieces in order, and drops the tag piece with the tag', async () => {
    (await node('debian', ['work'], pieces)).apply();
    expect(shell(`/bin/${name}`, '-lc', 'echo "$LOGIN"')).toBe('vi os work');
    expect(shell(`/bin/${name}`, '-ic', 'echo "$RC"')).toBe('50000 os work');
    (await node('debian', [], pieces)).apply();
    expect(shell(`/bin/${name}`, '-lc', 'echo "$LOGIN"')).toBe('vi os');
    expect(shell(`/bin/${name}`, '-ic', 'echo "$RC"')).toBe('50000 os');
  });
});

test('the load line joins a file with no final newline, once, and other lines are not drift', async () => {
  put('.zshrc', 'export OWN=1');
  const { apply, step } = await node('debian', []);
  apply();
  const line = '[ ! -f ~/.config/fleet-shell/zshrc ] || . ~/.config/fleet-shell/zshrc';
  expect(read('.zshrc')).toBe(`export OWN=1\n${line}\n`);
  put('.zshrc', `${read('.zshrc')}export TOOL=1\n`);
  apply();
  expect(read('.zshrc')).toBe(`export OWN=1\n${line}\nexport TOOL=1\n`);
  put('.zshrc', 'export OWN=1\n');
  expect(step('shell-file.zsh.line')('check')).toBe(1);
});

test('the bash login line goes in the file bash reads, and follows a tool that adds an earlier one', async () => {
  put('.profile', 'export OWN=1\n');
  const { apply, step } = await node('debian', []);
  apply();
  expect(existsSync(inHome('.bash_profile'))).toBe(false);
  expect(shell('/bin/bash', '-lc', 'echo "$OWN $EDITOR"')).toBe('1 vi');
  put('.bash_profile', 'export TOOL=1\n');
  expect(step('shell-file.bash-login.line')('check')).toBe(1);
  apply();
  expect(shell('/bin/bash', '-lc', 'echo "$TOOL $EDITOR"')).toBe('1 vi');
});

test('a login bash on a Mac loads the interactive file too', async () => {
  (await node('darwin', [])).apply();
  expect(shell('/bin/bash', '-lc', 'echo "$EDITOR $HISTSIZE"')).toBe('vi 50000');
});

test('the load line does nothing once the file it names is gone', async () => {
  put('.zshrc', '');
  const { step } = await node('debian', []);
  expect(step('shell-file.bash.line')('apply')).toBe(0);
  expect(shell('/bin/bash', '-ic', 'echo "started $?"')).toBe('started 0');
});

describe('a Git key', () => {
  const git = (...args: string[]) =>
    Bun.spawnSync(['git', 'config', '--global', ...args], {
      env: { GIT_CONFIG_NOSYSTEM: '1', HOME: home, PATH: '/usr/bin:/bin' },
    })
      .stdout.toString()
      .trim();

  test('is set beside the keys that others wrote, and a changed value is drift', async () => {
    put(
      '.gitconfig',
      '[credential "https://example.com"]\n\thelper =\n\thelper = !tool auth\n[pull]\n\trebase = true\n',
    );
    const { step } = await node('debian', ['work']);
    for (const [name, before] of [
      ['default-branch', 1],
      ['pull-rebase', 2],
      ['email', 1],
    ] as const) {
      const key = step(`git-config.${name}.set`);
      expect(key('check')).toBe(before);
      expect(key('apply')).toBe(0);
      expect(key('check')).toBe(0);
    }
    expect(git('--get', 'user.email')).toBe('user@example.com');
    expect(git('--get-all', 'credential.https://example.com.helper')).toBe('!tool auth');
    git('pull.rebase', 'merges');
    expect(step('git-config.pull-rebase.set')('check')).toBe(2);
  });

  test('declared absent goes, and leaves the others', async () => {
    put('.gitconfig', '[pull]\n\trebase = merges\n[push]\n\tdefault = simple\n');
    const { step } = await node('debian', [], {
      'layers/host-node-a/repeats.yaml':
        'git-config:\n  entries:\n    pull-rebase: {key: pull.rebase, value: "false", state: absent}\n',
    });
    const key = step('git-config.pull-rebase.set');
    expect(key('down')).toBe(0);
    expect(key('check')).toBe(1);
    expect(git('--get', 'push.default')).toBe('simple');
  });

  test('fails its check, not its state, on a file Git cannot read', async () => {
    put('.gitconfig', '[broken\n');
    const { step } = await node('debian', []);
    expect(step('git-config.pull-rebase.set')('check')).toBe(3);
  });
});
