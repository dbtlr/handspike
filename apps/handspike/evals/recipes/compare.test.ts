import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { differences } from './compare.js';
import { effectiveRecipes } from './effective.js';
import { effectiveProcedures, procedureDifferences } from './procedures.js';
import { reuseProblems } from './reuse.js';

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
    const procedures = await effectiveProcedures(reference(scenario));
    expect(procedureDifferences(procedures, procedures)).toEqual([]);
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

test('a use that places a package from another scope agrees', async () => {
  const checkout = copyOf('staged-rollout');
  const file = join(checkout, 'layers/tag-feed-server/recipes.yaml');
  mkdirSync(join(checkout, 'layers/host-node-a'));
  cpSync(file, join(checkout, 'layers/host-node-a/recipes.yaml'));
  rmSync(file);
  expect(
    differences(
      await effectiveRecipes(reference('staged-rollout')),
      await effectiveRecipes(checkout),
    ),
  ).toEqual([]);
});

test('a job that does not wait for the package of its program is a difference', async () => {
  const checkout = copyOf('staged-rollout');
  const file = join(checkout, clientUse);
  const text = readFileSync(file, 'utf8');
  const literal = text.replace('{ ref: command }', '/usr/bin/feed-client');
  expect(literal).not.toBe(text);
  writeFileSync(file, literal);
  const found = differences(
    await effectiveRecipes(reference('staged-rollout')),
    await effectiveRecipes(checkout),
  );
  expect(found.map((line) => line.split('\n')[0])).toEqual([
    'node-b: waits differ',
    'node-c: waits differ',
  ]);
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

/** A copy of a scenario's reference with one file's text changed. The text must be there. */
function edited(scenario: string, path: string, ...changes: [from: string, to: string][]): string {
  const checkout = copyOf(scenario);
  const file = join(checkout, path);
  let text = readFileSync(file, 'utf8');
  for (const [from, to] of changes) {
    expect(text).toContain(from);
    text = text.replace(from, () => to);
  }
  writeFileSync(file, text);
  return checkout;
}

/** The first line of each difference between a scenario's reference and a candidate. */
async function changedParts(scenario: string, candidate: string): Promise<string[]> {
  return differences(
    await effectiveRecipes(reference(scenario)),
    await effectiveRecipes(candidate),
  ).map((line) => line.split('\n')[0]!);
}

const shared = 'layers/base/recipes.yaml';
const nodeA = 'layers/host-node-a/recipes.yaml';
const apiUse = `  api:
    recipe: git-checkout
    with: { path: '\${projects.root}/api', remote: 'https://example.com/org/api.git' }
    compose:
      env: { recipe: uv-environment, with: { directory: { ref: directory } } }
      config: { recipe: local-config, with: { directory: { ref: destination } } }
`;

test('a combination moved into a named recipe agrees with the same additions on the use', async () => {
  const named = edited(
    'mixed-projects',
    shared,
    [
      'use:\n  api:',
      `  python-project:
    inputs: [path, remote]
    use:
      project:
        recipe: git-checkout
        with: { path: '\${path}', remote: '\${remote}' }
        compose:
          env: { recipe: uv-environment, with: { directory: { ref: directory } } }
          config: { recipe: local-config, with: { directory: { ref: destination } } }
    expose: { directory: project.directory }
use:
  api:`,
    ],
    [
      apiUse,
      `  api: { recipe: python-project, with: { path: '\${projects.root}/api', remote: 'https://example.com/org/api.git' } }
`,
    ],
  );
  expect(await changedParts('mixed-projects', named)).toEqual([]);
});

test('a plain path where a reference is needed is a difference for a step and for a file', async () => {
  const step = edited('mixed-projects', shared, [
    'env: { recipe: uv-environment, with: { directory: { ref: directory } } }',
    `env: { recipe: uv-environment, with: { directory: '\${projects.root}/api' } }`,
  ]);
  expect(await changedParts('mixed-projects', step)).toEqual([
    'node-a: scripts differ',
    'node-b: scripts differ',
  ]);
  const file = edited('mixed-projects', shared, [
    'config: { recipe: local-config, with: { directory: { ref: destination } } }',
    `config: { recipe: local-config, with: { directory: '~/\${projects.root}/api' } }`,
  ]);
  expect(await changedParts('mixed-projects', file)).toEqual([
    'node-a: waits differ',
    'node-b: waits differ',
  ]);
});

test('another value of the same prerequisite is a difference', async () => {
  const remote = edited('mixed-projects', shared, [
    `directory: { value: '\${path}', requires: [clone] }`,
    `directory: { value: '\${remote}', requires: [clone] }`,
  ]);
  expect(await changedParts('mixed-projects', remote)).toEqual([
    'node-a: values taken from other steps differ',
    'node-b: values taken from other steps differ',
  ]);
});

test('a registration that also waits for the environment is a difference', async () => {
  const chained = edited(
    'mixed-projects',
    shared,
    [
      'apply: \'uv sync --locked --no-python-downloads --directory "$DIR"\'\n',
      `apply: 'uv sync --locked --no-python-downloads --directory "$DIR"'\n    expose:\n      ready: { value: '\${directory}', requires: [sync] }\n`,
    ],
    [
      '    compose:\n      env: { recipe: uv-environment, with: { directory: { ref: directory } } }\n',
      '    compose:\n',
    ],
    [
      'use:\n  api:',
      'use:\n  env: { recipe: uv-environment, with: { directory: { ref: api.directory } } }\n  api:',
    ],
  );
  // Moving the environment to a use of its own changes nothing.
  expect(await changedParts('mixed-projects', chained)).toEqual([]);
  const file = join(chained, nodeA);
  writeFileSync(file, readFileSync(file, 'utf8').replace('api.directory', 'env.ready'));
  expect(await changedParts('mixed-projects', chained)).toEqual(['node-a: scripts differ']);
});

test('an editor step on the project that has no editor is a difference', async () => {
  const everywhere = edited('mixed-projects', nodeA, [
    'use:\n',
    'use:\n  cli-editor: { recipe: t3-project, with: { directory: { ref: cli.directory } } }\n',
  ]);
  expect(await changedParts('mixed-projects', everywhere)).toEqual(['node-a: scripts differ']);
});

test('withdrawing what must be removed, or removing what must be withdrawn, is a difference', async () => {
  const withdrawn = edited('mixed-projects-remove', nodeA, [
    '      editor: { recipe: t3-project, with: { directory: { ref: directory } }, state: absent }\n',
    '',
  ]);
  expect(await changedParts('mixed-projects-remove', withdrawn)).toEqual([
    'node-a: scripts differ',
  ]);
  const removed = edited('mixed-projects-remove', nodeA, [
    'notes: null',
    'notes: { recipe: t3-project, with: { directory: documents/notes }, state: absent }',
  ]);
  expect(await changedParts('mixed-projects-remove', removed)).toEqual(['node-a: scripts differ']);
});

/** The workspaces reference with named recipes instead of a repeat. */
function workspacesAsNamedRecipes(): string {
  const recipes = Bun.YAML.parse(
    readFileSync(join(reference('workspaces'), 'layers/base/repeats.yaml'), 'utf8'),
  ) as { workspace: { steps: Record<'clone' | 'tools', { inputs: unknown; outputs?: unknown }> } };
  const { clone, tools } = recipes.workspace.steps;
  const { outputs: _outputs, ...cloneStep } = clone;
  const checkout = copyOf('workspaces');
  rmSync(join(checkout, 'layers'), { recursive: true });
  mkdirSync(join(checkout, 'layers/base'), { recursive: true });
  mkdirSync(join(checkout, 'layers/host-node-b'));
  const place = (name: string, remote: string) => ({
    recipe: 'checkout',
    with: { path: `\${root}/${name}`, remote },
    compose: { tools: { recipe: 'tools', with: { directory: { ref: 'directory' } } } },
  });
  writeFileSync(join(checkout, 'layers/base/variables.yaml'), 'root: work\n');
  writeFileSync(
    join(checkout, 'layers/base/recipes.yaml'),
    JSON.stringify({
      recipes: {
        checkout: {
          inputs: ['path', 'remote'],
          steps: { clone: { ...cloneStep, inputs: { DIR: `\${path}`, REMOTE: `\${remote}` } } },
          expose: { directory: { value: `\${path}`, requires: ['clone'] } },
        },
        tools: {
          inputs: ['directory'],
          steps: { tools: { ...tools, inputs: { DIR: `\${directory}` } } },
        },
      },
      use: {
        tool: place('tool', 'https://example.com/org/tool.git'),
        site: place('site', 'git@example.com:org/site.git'),
      },
    }),
  );
  writeFileSync(join(checkout, 'layers/host-node-b/recipes.yaml'), 'use: { site: null }\n');
  return checkout;
}

test('a folder passed as a step output agrees with the same folder passed by reference', async () => {
  expect(await changedParts('workspaces', workspacesAsNamedRecipes())).toEqual([]);
});

test('a job, key or step that no longer waits for the file or package it uses is a difference', async () => {
  const fleet = (command: string) => {
    const checkout = makeScratchDirectory('recipe-waits');
    mkdirSync(join(checkout, 'fleet/hosts'), { recursive: true });
    mkdirSync(join(checkout, 'layers/base'), { recursive: true });
    writeFileSync(join(checkout, 'fleet/hosts/node-a.yaml'), 'name: node-a\nos: debian\n');
    writeFileSync(
      join(checkout, 'layers/base/recipes.yaml'),
      `recipes:
  tool:
    packages: { jq: { manager: apt, name: jq } }
    files: { "~/bin/report": { content: "x", mode: "0755" } }
    expose: { command: { value: /home/user/bin/report, requires: ["~/bin/report", jq] } }
  consumers:
    inputs: [command]
    jobs: { report: { command: "\${command}", log: "~/report.log", schedule: { at: ["02:30"] } } }
    keys: { shown: { path: "~/.app.json", format: json, key: [command], hold: enforce, value: "\${command}" } }
    steps: { ready: { inputs: { COMMAND: "\${command}" }, check: "true", apply: "true" } }
use:
  tool: { recipe: tool }
  consumers: { recipe: consumers, with: { command: ${command} } }
`,
    );
    return effectiveRecipes(checkout);
  };
  const waiting = await fleet('{ ref: tool.command }');
  const [scripts, waits] = differences(waiting, await fleet('/home/user/bin/report'));
  expect(scripts).toContain('node-a: scripts differ');
  expect(scripts).toContain('package apt:jq');
  expect(waits).toContain('node-a: waits differ');
  expect(waits).toContain('job report');
  expect(waits).toContain('key ~/.app.json');
  expect(waits).toContain('file ~/bin/report');
});

/** What the reuse check says about a candidate, which must otherwise match the reference. */
async function reuse(scenario: string, candidate: string): Promise<string[]> {
  expect(await changedParts(scenario, candidate)).toEqual([]);
  return reuseProblems(join(scenarios, scenario), candidate);
}

/** The reference with every step written out for each Node, and no repeat, recipe or variable. */
async function writtenOut(scenario: string): Promise<string> {
  const recipes = await effectiveRecipes(reference(scenario));
  const checkout = copyOf(scenario);
  rmSync(join(checkout, 'layers'), { recursive: true });
  for (const [node, { scripts }] of Object.entries(recipes)) {
    mkdirSync(join(checkout, `layers/host-${node}`), { recursive: true });
    const steps = Object.entries(scripts).map(([name, { name: _name, ...step }]) => [name, step]);
    writeFileSync(
      join(checkout, `layers/host-${node}/scripts.yaml`),
      JSON.stringify(Object.fromEntries(steps)),
    );
  }
  return checkout;
}

test.each(readdirSync(scenarios))('the %s reference shares what its prompt asks', async (name) => {
  expect(await reuse(name, reference(name))).toEqual([]);
});

test('steps and a folder written out for each project and Node are not shared', async () => {
  expect(await reuse('workspaces', await writtenOut('workspaces'))).toEqual([
    'The reference declares 2 script steps and the candidate 6. Shared steps are written more than once: scripts.yaml workspace.site.clone in host-node-a, scripts.yaml workspace.site.tools in host-node-a, scripts.yaml workspace.tool.clone in host-node-a, scripts.yaml workspace.tool.clone in host-node-b, scripts.yaml workspace.tool.tools in host-node-a, scripts.yaml workspace.tool.tools in host-node-b',
    expect.stringMatching(/^The folder work is written 3 times instead of once: /u),
  ]);
});

test('a variable named like the folder is not a second copy of it', async () => {
  const checkout = edited('mixed-projects', 'layers/base/variables.yaml', ['projects:', 'work:']);
  const file = join(checkout, shared);
  writeFileSync(file, readFileSync(file, 'utf8').replaceAll('projects.root', 'work.root'));
  expect(await reuse('mixed-projects', checkout)).toEqual([]);
});

test('a second recipe for a step the first already declares is not shared', async () => {
  const text = readFileSync(join(reference('mixed-projects'), shared), 'utf8');
  const copied = text.slice(text.indexOf('  git-checkout:'), text.indexOf('  uv-environment:'));
  const checkout = edited(
    'mixed-projects',
    shared,
    ['  uv-environment:', `${copied.replace('git-checkout', 'cli-checkout')}  uv-environment:`],
    ['  cli:\n    recipe: git-checkout', '  cli:\n    recipe: cli-checkout'],
  );
  expect(await reuse('mixed-projects', checkout)).toEqual([
    expect.stringContaining('The reference declares 4 script steps and the candidate 5.'),
  ]);
});

test('a project that gets another part in place of its own does not share steps as asked', async () => {
  const toolchain = 'tools: { recipe: rustup-toolchain, with: { directory: { ref: directory } } }';
  for (const part of ['t3-project', 'uv-environment']) {
    const swapped = edited('mixed-projects', shared, [
      toolchain,
      toolchain.replace('rustup-toolchain', part),
    ]);
    expect(await reuse('mixed-projects', swapped)).toEqual([
      expect.stringContaining('Steps do not share their text as they do in the reference.'),
    ]);
  }
});

test('a step shared through a repeat or through a named recipe is shared either way', async () => {
  expect(await reuse('workspaces', workspacesAsNamedRecipes())).toEqual([]);
});

const procedureFile = 'fleet/procedures/update-notes.yaml';

/** What the grader finds when the reference's procedure is changed by `edit`. */
async function procedureFindings(
  edit: (text: string) => string,
  // Made to the reference as well, for a field that its procedure does not have.
  both: (text: string) => string = (text) => text,
): Promise<string[]> {
  const checkout = copyOf('ordered-update');
  const file = join(checkout, procedureFile);
  const text = both(readFileSync(file, 'utf8'));
  writeFileSync(file, text);
  const want = await effectiveProcedures(checkout);
  const changed = edit(text);
  // An edit that no longer matches the reference would prove nothing.
  expect(changed).not.toBe(text);
  writeFileSync(file, changed);
  return procedureDifferences(want, await effectiveProcedures(checkout)).map(
    (line) => line.split('\n')[0]!,
  );
}

test('a procedure with other stage, step and Bash names for the same work agrees', async () => {
  expect(
    await procedureFindings((text) =>
      text
        .replace(
          'name: export\n    on: { node: node-a }',
          'name: copy\n    on: { tag: notes-server }',
        )
        .replace('- name: migrate', '- name: bring-up-to-date')
        .replaceAll('current=', 'now=')
        .replaceAll('"$current"', '"$now"')
        .replace(`{ FILE: '\${exports}/before`, "{ TARGET: '/srv/exports/before")
        .replace('"$FILE"', '"$TARGET"'),
    ),
  ).toEqual([]);
});

test('a missing procedure is a difference, and so is one the reference does not have', async () => {
  const checkout = copyOf('ordered-update');
  rmSync(join(checkout, procedureFile));
  const want = await effectiveProcedures(reference('ordered-update'));
  const got = await effectiveProcedures(checkout);
  expect(procedureDifferences(want, got)).toEqual([
    'procedure update-notes: only the reference declares it',
  ]);
  expect(procedureDifferences(got, want)).toEqual([
    'procedure update-notes: only the candidate declares it',
  ]);
});

const migrateCheck = /( {6}- name: migrate\n) {8}check: \|\n(?: {10}.*\n)+/u;
const clients = / {2}- name: clients\n[^]*$/u;

test.each([
  ['drops a stage', (text: string) => text.replace(clients, ''), 'stages differ'],
  [
    'joins the copy and the update in one stage',
    (text: string) => text.replace('  - name: server\n    on: { node: node-a }\n    steps:\n', ''),
    'stages differ',
  ],
  [
    'turns a checked step into an action',
    (text: string) => text.replace(migrateCheck, '$1'),
    'stage 2 differs',
  ],
  [
    'checks for the copy, so an old one would stand in for it',
    (text: string) =>
      text.replace(
        "        apply: '/usr/local/bin/notes-server export",
        '        check: test -f "$FILE" || exit 1\n        apply: \'/usr/local/bin/notes-server export',
      ),
    'stage 1 differs',
  ],
  [
    'updates one client only',
    (text: string) => text.replace('{ tag: notes-client }', '{ node: node-b }'),
    'stage 3 differs',
  ],
  [
    'updates the clients first',
    (text: string) => {
      const last = clients.exec(text)![0];
      return text.replace(last, '').replace('stages:\n', `stages:\n${last}`);
    },
    'stage 1 differs',
  ],
  [
    'writes the version in the file',
    (text: string) => text.replaceAll(`'\${version}'`, "'3.2.0'"),
    'stage 2 differs',
  ],
  [
    'asks for another input',
    (text: string) => text.replace('[version]', '[version, folder]'),
    'inputs differ',
  ],
])('a procedure that %s is a difference', async (_what, edit, found) => {
  expect(await procedureFindings(edit)).toContain(`procedure update-notes: ${found}`);
});

const migrateApply = '        apply: /usr/local/bin/notes-server migrate\n';
const migrateDown = '        down: /usr/local/bin/notes-server restore\n';
const withDown = (text: string) => text.replace(migrateApply, `${migrateApply}${migrateDown}`);

test('a procedure that drops a down is a difference, whatever a failed step does', async () => {
  const both = (text: string) => `onFailure: stop\n${withDown(text)}`;
  expect(await procedureFindings((text) => text.replace(migrateDown, ''), both)).toEqual([
    'procedure update-notes: stage 2 differs',
  ]);
  // The Bash of a down is the writer's, as that of an apply is.
  expect(await procedureFindings((text) => text.replace('restore', 'revert'), both)).toEqual([]);
});

test('a procedure with another failure choice is a difference, and one that writes the default is not', async () => {
  expect(await procedureFindings((text) => `onFailure: stop\n${text}`, withDown)).toEqual([
    'procedure update-notes: what a failed step does differs',
  ]);
  expect(await procedureFindings((text) => `onFailure: rollback\n${text}`, withDown)).toEqual([]);
});

const rolloutFile = 'fleet/procedures/roll-out-feed.yaml';

/** What the grader finds when the reference's rollout is changed by `edit`. */
async function rolloutFindings(
  edit: (text: string) => string,
  more: Readonly<Record<string, string>> = {},
): Promise<string[]> {
  const checkout = copyOf('staged-rollout');
  const file = join(checkout, rolloutFile);
  const text = readFileSync(file, 'utf8');
  const changed = edit(text);
  expect(changed).not.toBe(text);
  writeFileSync(file, changed);
  for (const [path, content] of Object.entries(more)) {
    writeFileSync(join(checkout, path), content);
  }
  const want = await effectiveProcedures(reference('staged-rollout'));
  return procedureDifferences(want, await effectiveProcedures(checkout)).map(
    (line) => line.split('\n')[0]!,
  );
}

const clientUse = 'layers/tag-feed-client/recipes.yaml';
const singly = `      - package: 'apt:feed-client'
      - file: ~/.config/feed/client.conf
      - job: feed-sync
`;

test('a rollout with other stage and use names, and an entry the use covers already, agrees', async () => {
  const uses = readFileSync(join(reference('staged-rollout'), clientUse), 'utf8');
  expect(
    await rolloutFindings(
      (text) =>
        text
          .replace('name: server', 'name: first')
          .replace('{ node: node-a }', '{ tag: feed-server }')
          .replace('- use: feed-client\n', `- use: client\n${singly}`),
      { [clientUse]: uses.replace('  feed-client:\n', '  client:\n') },
    ),
  ).toEqual([]);
});

test('a rollout that lists a use where the reference lists its one package agrees', async () => {
  expect(
    await rolloutFindings((text) => text.replace("package: 'apt:feed-tools'", 'use: tools')),
  ).toEqual([]);
});

const clientStage = / {2}- name: clients\n[^]*$/u;

test.each([
  [
    'lists the parts of a use singly',
    (text: string) => text.replace('      - use: feed-client\n', singly),
    'stage 2 differs',
  ],
  [
    'lists a package where the reference lists the use',
    (text: string) => text.replace('use: feed-server', "package: 'apt:feed-server'"),
    'stage 1 differs',
  ],
  [
    'drops an entry',
    (text: string) => text.replace("      - package: 'apt:feed-tools'\n", ''),
    'stage 2 differs',
  ],
  [
    'lists for one client only',
    (text: string) => text.replace('{ tag: feed-client }', '{ node: node-b }'),
    'stage 2 differs',
  ],
  ['leaves the clients unlisted', (text: string) => text.replace(clientStage, ''), 'stages differ'],
  [
    'rolls out the clients first',
    (text: string) => {
      const last = clientStage.exec(text)![0];
      return text.replace(last, '').replace('stages:\n', `stages:\n${last}`);
    },
    'stage 1 differs',
  ],
  [
    'runs a step of its own in place of the rollout',
    (text: string) =>
      text.replace(
        'rollout:\n      - use: feed-server',
        'steps:\n      - {name: install, apply: apt-get install feed-server}',
      ),
    'stage 1 differs',
  ],
])('a rollout that %s is a difference', async (_what, edit, found) => {
  expect(await rolloutFindings(edit)).toContain(`procedure roll-out-feed: ${found}`);
});
