import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { differences } from './compare.js';
import { effectiveRecipes } from './effective.js';

const scenarios = join(import.meta.dirname, 'scenarios');
const reference = (scenario: string) => join(scenarios, scenario, 'reference');

/** A copy of a scenario's reference checkout to change. */
function copyOf(scenario: string): string {
  const checkout = makeScratchDirectory('recipe-grade');
  cpSync(reference(scenario), checkout, { recursive: true });
  return checkout;
}

test.each(readdirSync(scenarios))(
  'the %s reference composes and agrees with itself',
  async (scenario) => {
    const recipes = await effectiveRecipes(reference(scenario));
    expect(differences(recipes, recipes)).toEqual([]);
  },
);

test('a checkout with other scopes, tags and names for the same declarations agrees', async () => {
  const checkout = copyOf('two-nodes');
  writeFileSync(
    join(checkout, 'fleet/hosts/node-b.yaml'),
    'name: node-b\nos: debian\ntags: [backup]\n',
  );
  const keys = join(checkout, 'layers/base/keys.yaml');
  writeFileSync(keys, readFileSync(keys, 'utf8').replace('editor-theme:', 'theme:'));
  rmSync(join(checkout, 'layers/tag-workstation/grants.yaml'));
  writeFileSync(join(checkout, 'layers/host-node-a/grants.yaml'), '[apply]\n');
  const candidate = await effectiveRecipes(checkout);
  expect(differences(await effectiveRecipes(reference('two-nodes')), candidate)).toEqual([]);
});

test('apply granted in the Node file agrees with apply granted by a scope', async () => {
  const checkout = copyOf('mac-pilot');
  writeFileSync(
    join(checkout, 'fleet/hosts/node-a.yaml'),
    'name: node-a\nos: darwin\naccess: user\n',
  );
  writeFileSync(join(checkout, 'layers/base/grants.yaml'), '[apply]\n');
  expect(
    differences(await effectiveRecipes(reference('mac-pilot')), await effectiveRecipes(checkout)),
  ).toEqual([]);
});

test('a different mode or file text is a difference', async () => {
  const checkout = copyOf('mac-pilot');
  writeFileSync(join(checkout, 'layers/base/files.yaml'), '"~/.vimrc": {mode: "0644"}\n');
  writeFileSync(join(checkout, 'layers/base/files/.inputrc'), 'set editing-mode emacs\n');
  const found = differences(
    await effectiveRecipes(reference('mac-pilot')),
    await effectiveRecipes(checkout),
  );
  expect(found.map((line) => line.split('\n')[0])).toEqual([
    'node-a: entries differ',
    'node-a: files differ',
  ]);
});

test('a script step that takes its label as Bash text is a difference', async () => {
  const checkout = copyOf('two-nodes');
  writeFileSync(
    join(checkout, 'layers/host-node-b/scripts.yaml'),
    [
      'backup-directory:',
      '  outputs: [directory]',
      '  check: test -d "$HOME/backups" || exit 1',
      '  apply: mkdir -p "$HOME/backups"',
      'backup-label:',
      '  inputs:',
      '    DIRECTORY: {step: backup-directory, output: directory}',
      '  check: grep -qx nightly "$DIRECTORY/latest" || exit 2',
      '  apply: echo nightly > "$DIRECTORY/latest"',
      '',
    ].join('\n'),
  );
  const found = differences(
    await effectiveRecipes(reference('two-nodes')),
    await effectiveRecipes(checkout),
  );
  expect(found.map((line) => line.split('\n')[0])).toEqual(['node-b: scripts differ']);
});

test('mise tools declared per Node agree, and another pin or a Homebrew item on Debian differs', async () => {
  const want = await effectiveRecipes(reference('mise-tools'));
  const moved = copyOf('mise-tools');
  rmSync(join(moved, 'layers/os-darwin'), { recursive: true });
  for (const node of ['node-a', 'node-b']) {
    const mac =
      node === 'node-a'
        ? '  - {manager: brew, name: python@3.13, version: latest}\n  - {manager: brew, name: jq}\n'
        : '';
    mkdirSync(join(moved, `layers/host-${node}`));
    writeFileSync(
      join(moved, `layers/host-${node}/packages.yaml`),
      `items:\n${mac}  - {manager: mise, name: ripgrep, state: absent}\n`,
    );
  }
  writeFileSync(
    join(moved, 'layers/base/packages.yaml'),
    'items:\n  - {manager: mise, name: npm:prettier, version: latest, options: {minimumReleaseAge: "7d"}}\n  - {manager: mise, name: node, version: "22", autoUpdate: true, options: {minimumReleaseAge: "0s"}}\n',
  );
  expect(differences(want, await effectiveRecipes(moved))).toEqual([]);

  const changed = copyOf('mise-tools');
  writeFileSync(
    join(changed, 'layers/base/packages.yaml'),
    'items:\n  - {manager: mise, name: node, version: "22.4.1"}\n  - {manager: mise, name: npm:prettier, version: latest}\n  - {manager: mise, name: ripgrep, state: absent}\n  - {manager: brew, name: jq}\n',
  );
  rmSync(join(changed, 'layers/os-darwin'), { recursive: true });
  const found = differences(want, await effectiveRecipes(changed));
  expect(found.map((line) => line.split('\n')[0])).toEqual([
    'node-a: packages differ',
    'node-b: packages differ',
  ]);
});

test('apt packages declared per Node agree, and another elevation or an apt item on the Mac differs', async () => {
  const want = await effectiveRecipes(reference('apt-packages'));
  const moved = copyOf('apt-packages');
  rmSync(join(moved, 'layers/os-debian'), { recursive: true });
  const apt =
    '  - {manager: apt, name: example-tool, version: "1:2.0-2~deb13"}\n  - {manager: apt, name: git, version: ">=1:2.40 <1:3"}\n  - {manager: apt, name: telnet, state: absent}\n  - {manager: apt, name: htop}\n  - {manager: apt, name: curl, version: latest}\n';
  mkdirSync(join(moved, 'layers/host-node-b'));
  writeFileSync(
    join(moved, 'layers/host-node-b/packages.yaml'),
    `items:\n${apt}apt: {elevation: sudo}\n`,
  );
  writeFileSync(
    join(moved, 'layers/host-node-c/packages.yaml'),
    `items:\n${apt}apt: {elevation: user}\n`,
  );
  expect(differences(want, await effectiveRecipes(moved))).toEqual([]);

  const changed = copyOf('apt-packages');
  writeFileSync(
    join(changed, 'layers/base/packages.yaml'),
    `items:\n  - {manager: mise, name: node, version: "22"}\n${apt}apt: {elevation: user}\n`,
  );
  rmSync(join(changed, 'layers/os-debian'), { recursive: true });
  const found = differences(want, await effectiveRecipes(changed));
  expect(found.map((line) => line.split('\n')[0])).toEqual([
    'node-a: packages differ',
    'node-b: packages differ',
  ]);
});

test('the mise example delegates Node.js alone and checks every six hours on the Debian Node', async () => {
  const want = await effectiveRecipes(reference('mise-tools'));
  expect(want['node-b']?.host).toMatchObject({ packageUpdateInterval: 21600 });
  expect(want['node-a']?.host).not.toHaveProperty('packageUpdateInterval');
  for (const recipe of Object.values(want)) {
    expect(recipe.packages).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ manager: 'mise', name: 'node', autoUpdate: true, version: '22' }),
      ]),
    });
  }
  const other = copyOf('mise-tools');
  writeFileSync(join(other, 'fleet/hosts/node-b.yaml'), 'name: node-b\nos: debian\n');
  expect(
    differences(want, await effectiveRecipes(other)).map((line) => line.split('\n')[0]),
  ).toEqual(['node-b: host differ']);
});

test('a change to a job schedule changes the effective recipe', async () => {
  const checkout = copyOf('mac-pilot');
  writeFileSync(
    join(checkout, 'layers/base/jobs.yaml'),
    'sync: {command: /bin/sync, log: "~/sync.log", schedule: {everyMinutes: 15}}\n',
  );
  const found = differences(
    await effectiveRecipes(reference('mac-pilot')),
    await effectiveRecipes(checkout),
  );
  expect(found[0]).toContain('jobs differ');
});

test('the grader detects a changed argument boundary in a standing sudo check', async () => {
  const want = await effectiveRecipes(reference('standing-sudo'));
  const candidate = copyOf('standing-sudo');
  const scripts = join(candidate, 'layers/base/scripts.yaml');
  writeFileSync(
    scripts,
    readFileSync(scripts, 'utf8').replace('[--index, public]', '["--index public"]'),
  );
  expect(differences(want, await effectiveRecipes(candidate))).toEqual([
    expect.stringContaining('node-a: scripts differ'),
  ]);
});

test('the grader detects a missing network barrier on a script step', async () => {
  const want = await effectiveRecipes(reference('network-change'));
  const candidate = copyOf('network-change');
  const scripts = join(candidate, 'layers/base/scripts.yaml');
  writeFileSync(scripts, readFileSync(scripts, 'utf8').replace('  changesNetwork: true\n', ''));
  expect(differences(want, await effectiveRecipes(candidate))).toEqual([
    expect.stringContaining('node-a: scripts differ'),
  ]);
});

test('a workspace step without a down, or a removed entry left present, is a difference', async () => {
  const withoutDown = copyOf('workspaces-t3');
  const steps = join(withoutDown, 'layers/base/repeats.yaml');
  writeFileSync(steps, readFileSync(steps, 'utf8').replace(/ {6}down: \|\n(?: {8}.*\n)+/u, ''));
  expect(
    differences(
      await effectiveRecipes(reference('workspaces-t3')),
      await effectiveRecipes(withoutDown),
    ).map((line) => line.split('\n')[0]),
  ).toEqual(['node-a: scripts differ', 'node-b: scripts differ']);
  const kept = copyOf('workspaces-remove');
  rmSync(join(kept, 'layers/host-node-a/repeats.yaml'));
  expect(
    differences(
      await effectiveRecipes(reference('workspaces-remove')),
      await effectiveRecipes(kept),
    ).map((line) => line.split('\n')[0]),
  ).toEqual(['node-a: scripts differ']);
});
