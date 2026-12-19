import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { composeNode } from '@handspike/hub/src/fleet-node.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { skillExample } from 'handspike/skills/examples.js';
import { expect, test } from 'vite-plus/test';

// Run the worked example's actual bodies with real programs and a private account.
async function workspace() {
  const home = makeScratchDirectory('workspace');
  const files = skillExample('references/workspaces.md').files;
  files.set('fleet/hosts/node-a.yaml', 'name: node-a\nos: debian\ntags: [dev]\n');
  for (const [path, text] of files) {
    const file = join(home, 'fleet-example', path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  const { scripts } = await composeNode(join(home, 'fleet-example'), 'node-a');
  const dir = 'work/example folder';
  const run = (body: string, inputs: Record<string, string> = {}) =>
    Bun.spawnSync(['/bin/bash', '--noprofile', '--norc', '-c', body], {
      cwd: home,
      env: {
        DIR: dir,
        GIT_CONFIG_NOSYSTEM: '1',
        HANDSPIKE_OUTPUTS: home,
        HOME: home,
        MISE_CEILING_PATHS: home,
        MISE_OFFLINE: '1',
        PATH: '/usr/bin:/bin',
        TMPDIR: home,
        ...inputs,
      },
      timeout: 10000,
    });
  return {
    clone: scripts.get('workspace.tool.clone')!,
    dir,
    home,
    run,
    tools: scripts.get('workspace.tool.tools')!,
  };
}

// Git as the operator runs it in a test: no account configuration, a fixed author.
const git = 'git -c user.name=Example -c user.email=user@example.com';

/** A workspace cloned by the step's own apply from a bare remote with one pushed commit. */
async function cloned() {
  const space = await workspace();
  const inputs = { REMOTE: join(space.home, 'source.git') };
  const setup = space.run(`
    set -e
    git init -q -b main seed
    echo example > seed/README
    ${git} -C seed add README
    ${git} -C seed commit -qm initial
    git clone -q --bare seed source.git
  `);
  expect(setup.exitCode, setup.stderr.toString()).toBe(0);
  const applied = space.run(space.clone.apply!, inputs);
  expect(applied.exitCode, applied.stderr.toString()).toBe(0);
  const absent = { ...inputs, HANDSPIKE_STATE: 'absent' };
  expect(space.run(space.clone.check, absent).exitCode).toBe(0);
  const down = (extra: Record<string, string> = {}) =>
    space.run(space.clone.down!, { ...absent, ...extra });
  return { ...space, absent, down, inputs };
}

test('the clone down removes a clean, pushed checkout and the check then finds it absent', async () => {
  const { absent, clone, dir, down, home, run } = await cloned();
  const removed = down();
  expect(removed.exitCode, removed.stderr.toString()).toBe(0);
  expect(existsSync(join(home, dir))).toBe(false);
  expect(run(clone.check, absent).exitCode).toBe(1);
  expect(existsSync(join(home, 'source.git'))).toBe(true);
});

test.each([
  ['a changed tracked file', 'echo changed >> README', /README/u],
  ['a staged new file', `echo new > staged && git add staged`, /staged/u],
  ['an untracked file', 'echo new > notes', /notes/u],
  ['an ignored file', 'echo secret > .env && echo .env >> .git/info/exclude', /\.env/u],
  [
    'a change Git is told not to see',
    'git update-index --assume-unchanged README && echo changed >> README',
    /README/u,
  ],
  ['a stash entry', `echo changed >> README && ${git} stash -q`, /stash@\{0\}/u],
  ['another worktree', 'git worktree add -q ../other-tree', /other-tree/u],
  ['an unpushed commit', `${git} commit -q --allow-empty -m local-work`, /local-work/u],
  [
    'an unpushed commit on a detached HEAD',
    `git checkout -q --detach && ${git} commit -q --allow-empty -m detached-work`,
    /detached-work/u,
  ],
  [
    'a commit only a local tag holds',
    `${git} commit -q --allow-empty -m tagged-work && git tag only-here && git reset -q --hard @{upstream}`,
    /tagged-work/u,
  ],
  [
    'a commit only another local ref holds',
    `${git} commit -q --allow-empty -m kept-work && git update-ref refs/kept/work HEAD && git reset -q --hard @{upstream}`,
    /kept-work/u,
  ],
])('the clone down keeps a checkout with %s', async (_, change, reported) => {
  const { dir, down, home, run } = await cloned();
  const made = run(`set -e; cd "$DIR"; ${change}`);
  expect(made.exitCode, made.stderr.toString()).toBe(0);
  const before = run(
    `cd "$DIR" && git rev-parse HEAD && git stash list && ls -A`,
  ).stdout.toString();
  const refused = down();
  expect(refused.exitCode).not.toBe(0);
  expect(refused.stderr.toString()).toMatch(reported);
  expect(existsSync(join(home, dir, '.git'))).toBe(true);
  expect(run(`cd "$DIR" && git rev-parse HEAD && git stash list && ls -A`).stdout.toString()).toBe(
    before,
  );
});

test('the clone down keeps a checkout whose remotes do not match the declaration', async () => {
  const { dir, down, home, run } = await cloned();
  expect(
    run('git -C "$DIR" remote set-url origin https://example.com/org/other.git').exitCode,
  ).toBe(0);
  const refused = down();
  expect(refused.exitCode).not.toBe(0);
  expect(refused.stderr.toString()).toContain('source.git');
  expect(existsSync(join(home, dir, '.git'))).toBe(true);
});

// A trailing slash makes test -L and rm follow the link, so the down must strip it first.
test.each(['', '/', '//'])(
  'the clone down never follows a symbolic link to delete the checkout it points at (dir%s)',
  async (suffix) => {
    const { dir, down, home, run } = await cloned();
    expect(run('mv "$DIR" elsewhere && ln -s "$HOME/elsewhere" "$DIR"').exitCode).toBe(0);
    const refused = down({ DIR: `${dir}${suffix}` });
    expect(refused.exitCode).toBe(3);
    expect(existsSync(join(home, 'elsewhere', 'README'))).toBe(true);
    expect(existsSync(join(home, dir))).toBe(true);
  },
);

test.each(['rev-parse', 'config', 'status', 'ls-files', 'stash', 'worktree', 'rev-list'])(
  'the clone down fails and keeps the checkout when git %s fails',
  async (command) => {
    const { dir, down, home } = await cloned();
    const shim = join(home, 'failing-git');
    mkdirSync(shim);
    writeFileSync(
      join(shim, 'git'),
      `#!/bin/sh\nfor word in "$@"; do test "$word" = ${command} && exit 128; done\nexec ${Bun.which('git', { PATH: '/usr/bin:/bin' })} "$@"\n`,
      { mode: 0o755 },
    );
    const failed = down({ PATH: `${shim}:/usr/bin:/bin` });
    expect(failed.exitCode).not.toBe(0);
    expect(existsSync(join(home, dir, 'README'))).toBe(true);
  },
);

test('the tools down revokes trust and the check then finds the workspace absent', async () => {
  const { home, dir, run, tools } = await workspace();
  mkdirSync(join(home, dir), { recursive: true });
  mkdirSync(join(home, '.local/bin'), { recursive: true });
  symlinkSync(Bun.which('mise')!, join(home, '.local/bin/mise'));
  writeFileSync(join(home, dir, 'mise.toml'), '[env]\nWORKSPACE_EXAMPLE = "child"\n');
  expect(run(tools.apply!).exitCode).toBe(0);
  const absent = { HANDSPIKE_STATE: 'absent' };
  expect(run(tools.check, absent).exitCode).toBe(0);
  const down = run(tools.down!, absent);
  expect(down.exitCode, down.stderr.toString()).toBe(0);
  expect(run(tools.check, absent).exitCode).toBe(1);
  expect(run('cd "$DIR" && "$HOME/.local/bin/mise" trust --show').stdout.toString()).toContain(
    'untrusted',
  );
  expect(existsSync(join(home, dir, 'mise.toml'))).toBe(true);
});

test('a workspace with nothing to trust is settled when present and absent when absent', async () => {
  const { home, dir, run, tools } = await workspace();
  mkdirSync(join(home, '.local/bin'), { recursive: true });
  symlinkSync(Bun.which('mise')!, join(home, '.local/bin/mise'));
  expect(run(tools.check, { HANDSPIKE_STATE: 'absent' }).exitCode).toBe(1);
  mkdirSync(join(home, dir), { recursive: true });
  expect(run(tools.check, { HANDSPIKE_STATE: 'present' }).exitCode).toBe(0);
  expect(run(tools.check, { HANDSPIKE_STATE: 'absent' }).exitCode).toBe(1);
});

test('the tools step ignores an untrusted parent with or without a workspace config', async () => {
  const { home, dir, run, tools } = await workspace();
  mkdirSync(join(home, dir), { recursive: true });
  mkdirSync(join(home, '.local/bin'), { recursive: true });
  symlinkSync(Bun.which('mise')!, join(home, '.local/bin/mise'));
  writeFileSync(join(home, 'work/mise.toml'), '[env]\nPARENT_EXAMPLE = "parent"\n');
  expect(run(tools.check).exitCode).toBe(0);
  writeFileSync(join(home, dir, 'mise.toml'), '[env]\nWORKSPACE_EXAMPLE = "child"\n');
  expect(run(tools.check).exitCode).toBe(1);
  const apply = run(tools.apply!);
  expect(apply.exitCode, apply.stderr.toString()).toBe(0);
  expect(run(tools.check).exitCode).toBe(0);
  expect(run('cd work && "$HOME/.local/bin/mise" trust --show').stdout.toString()).toContain(
    'work: untrusted',
  );
});

test('a failed checkout cannot settle on the next check just because Git left a repository', async () => {
  const { home, run, clone } = await workspace();
  const inputs = { REMOTE: join(home, 'source') };
  const setup = run(`
    set -e
    git init -q source
    cd source
    echo '*.bin filter=example' > .gitattributes
    echo example > test.bin
    git add .
    git -c user.name=Example -c user.email=user@example.com commit -qm initial
    git config --global filter.example.required true
    git config --global filter.example.smudge false
  `);
  expect(setup.exitCode, setup.stderr.toString()).toBe(0);
  expect(run(clone.check, inputs).exitCode).toBe(1);
  expect(run(clone.apply!, inputs).exitCode).not.toBe(0);
  expect(run(clone.check, inputs).exitCode).toBe(3);
});

test('a missing default branch cannot pass an empty checkout to the tools step', async () => {
  const { home, run, clone } = await workspace();
  const inputs = { REMOTE: join(home, 'source.git') };
  const setup = run(`
    set -e
    git init -q -b main source
    echo example > source/README
    git -C source add README
    git -C source -c user.name=Example -c user.email=user@example.com commit -qm initial
    git clone -q --bare source source.git
    git -C source.git symbolic-ref HEAD refs/heads/previous
  `);
  expect(setup.exitCode, setup.stderr.toString()).toBe(0);
  expect(run(clone.apply!, inputs).exitCode).not.toBe(0);
  expect(run(clone.check, inputs).exitCode).toBe(3);
  expect(await Bun.file(join(home, 'path')).exists()).toBe(false);
});

test('the checkout path is available to the next step only when a remote matches', async () => {
  const { home, run, clone } = await workspace();
  const inputs = { REMOTE: 'https://example.com/org/sample.git' };
  const setup = run(`
    set -e
    git init -q "$DIR"
    git -C "$DIR" remote add origin https://example.com/org/other.git
  `);
  expect(setup.exitCode, setup.stderr.toString()).toBe(0);
  expect(run(clone.check, inputs).exitCode).toBe(3);
  expect(run('git -C "$DIR" remote add upstream "$REMOTE"', inputs).exitCode).toBe(0);
  expect(run(clone.check, inputs).exitCode).toBe(0);
  expect(await Bun.file(join(home, 'path')).text()).toBe('work/example folder');
});

test('a Homebrew mise works when the Agent starts with just the system search path', async () => {
  const { home, dir, run, tools } = await workspace();
  const prefix = join(home, 'opt/homebrew');
  mkdirSync(join(prefix, 'bin'), { recursive: true });
  symlinkSync(Bun.which('mise')!, join(prefix, 'bin/mise'));
  mkdirSync(join(home, dir), { recursive: true });
  writeFileSync(join(home, dir, 'mise.toml'), '[env]\nWORKSPACE_EXAMPLE = "child"\n');
  const inGuest = (body: string) => run(body.replaceAll('/opt/homebrew', prefix));
  expect(inGuest(tools.check).exitCode).toBe(1);
  const applied = inGuest(tools.apply!);
  expect(applied.exitCode, applied.stderr.toString()).toBe(0);
  expect(inGuest(tools.check).exitCode).toBe(0);
});
