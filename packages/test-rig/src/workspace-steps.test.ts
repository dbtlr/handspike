import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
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
