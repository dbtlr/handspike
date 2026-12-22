import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { hostSchema } from '@handspike/engine/fleet/schema.js';
import { compose } from '@handspike/engine/layers/compose.js';
import { planRun } from '@handspike/engine/plan/run.js';
import { scriptsPlanner } from '@handspike/engine/plan/scripts.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, describe, expect, test } from 'vite-plus/test';

import { effectiveRecipes } from '../evals/recipes/effective.js';
import { skillExample } from './examples.js';

const example = skillExample('references/workspaces.md').files;
type Body = { check: string; apply: string; down?: string };
const declared = Bun.YAML.parse(example.get('layers/base/repeats.yaml') ?? '') as {
  workspace?: { steps?: { t3?: Body } };
};
const step: Body = declared.workspace?.steps?.t3 ?? { check: 'exit 99', apply: 'exit 99' };
const down = step.down ?? 'exit 99';

let home = '';
let calls = '';
beforeEach(() => {
  home = makeScratchDirectory('workspace-t3');
  calls = join(home, 'calls');
});

// Only the disposable rig talks to T3 Code. Here curl supplies a project snapshot and
// the real jq selects the workspace, including when a parent is also a project.
// Match the step's search path. A developer's mise shim cannot use its settings in a fresh HOME.
const jq = Bun.which('jq', { PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin' });

function program(name: string, body: string) {
  const file = join(home, '.local', 'bin', name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/sh\necho "${name} $*" >> "$HOME/calls"\n${body}\n`, { mode: 0o755 });
}

function run(body: string, register = 'true', state = 'present') {
  const ran = Bun.spawnSync(['/bin/bash', '--noprofile', '--norc', '-c', body], {
    cwd: home,
    env: {
      HOME: home,
      PATH: '/usr/bin:/bin',
      DIR: 'work/tool',
      REGISTER: register,
      HANDSPIKE_STATE: state,
    },
    timeout: 5000,
  });
  return {
    code: ran.exitCode,
    calls: existsSync(calls) ? readFileSync(calls, 'utf8').trim() : '',
    stderr: ran.stderr.toString(),
  };
}

beforeEach(() => {
  mkdirSync(join(home, 'work/tool'), { recursive: true });
  program('t3', 'exit 0');
  program('curl', 'cat "$HOME/snapshot"');
});

test('a Node that has not opted in makes no request and settles under either state', () => {
  expect(run(step.check, 'false')).toMatchObject({ code: 0, calls: '' });
  expect(run(step.check, 'false', 'absent')).toMatchObject({ code: 1, calls: '' });
  expect(run(down, 'false', 'absent')).toMatchObject({ calls: '' });
  expect(run(down, 'false', 'absent').code).not.toBe(0);
});

test('apply only adds the workspace project', () => {
  expect(run(step.apply)).toMatchObject({ code: 0, calls: 't3 project add work/tool' });
});

test('down removes only the exact workspace root, never with --force', () => {
  expect(run(down, 'true', 'absent')).toMatchObject({
    code: 0,
    calls: `t3 project remove ${join(home, 'work/tool')}`,
  });
});

test('down fails and says so when T3 Code keeps a project that has threads', () => {
  program(
    't3',
    'echo "Project is not empty. Pass --force to remove it and its threads." >&2; exit 1',
  );
  const refused = run(down, 'true', 'absent');
  expect(refused.code).not.toBe(0);
  expect(refused.stderr).toContain(`T3 Code kept the project at ${join(home, 'work/tool')}`);
  expect(refused.calls).not.toContain('--force');
});

test('an unavailable project list fails the check', () => {
  program('curl', 'exit 22');
  expect(run(step.check).code).toBe(3);
});

describe.runIf(jq)('reading the project list', () => {
  test.each([
    ['parent only', ['work'], 1],
    ['exact root', ['work', 'work/tool'], 0],
    ['duplicate roots', ['work/tool', 'work/tool'], 3],
  ] as const)('%s', (_, paths, status) => {
    const projects = paths.map((path) => ({ workspaceRoot: join(home, path), deletedAt: null }));
    writeFileSync(join(home, 'snapshot'), JSON.stringify({ projects }));
    const check = run(step.check);
    expect(check.calls).toMatch(/^curl [^\n]*--request GET/u);
    expect(check.code).toBe(status);
  });

  test('a deleted project is absent but an archived project stays archived', () => {
    const entry = { workspaceRoot: join(home, 'work/tool'), archivedAt: '2026-01-01' };
    for (const deletedAt of ['2026-01-02', null]) {
      writeFileSync(
        join(home, 'snapshot'),
        JSON.stringify({ projects: [{ ...entry, deletedAt }] }),
      );
      expect(run(step.check).code).toBe(deletedAt === null ? 0 : 1);
    }
  });

  test.each(['', 'not JSON', '{}', '{"projects": {}}', '{"projects": [{}]}'])(
    'a malformed response cannot trigger registration (%s)',
    (answer) => {
      writeFileSync(join(home, 'snapshot'), answer);
      expect(run(step.check).code).toBe(3);
    },
  );
});

test('only a Node tagged t3 registers its workspaces, and every Node keeps the Git and mise steps', async () => {
  const checkout = makeScratchDirectory('workspace-example');
  const files = new Map(example);
  files.set('fleet/hosts/node-a.yaml', 'name: node-a\nos: darwin\ntags: [dev, t3]\n');
  files.set('fleet/hosts/node-b.yaml', 'name: node-b\nos: debian\ntags: [dev]\n');
  for (const [path, text] of files) {
    mkdirSync(dirname(join(checkout, path)), { recursive: true });
    writeFileSync(join(checkout, path), text);
  }
  const recipes = await effectiveRecipes(checkout);
  const steps = (node: string) =>
    (recipes[node]?.scripts ?? {}) as Record<string, { inputs?: Record<string, unknown> }>;
  const register = (node: string) =>
    Object.fromEntries(
      Object.entries(steps(node))
        .filter(([name]) => name.endsWith('.t3'))
        .map(([name, value]) => [name, value.inputs?.REGISTER]),
    );
  expect(register('node-a')).toEqual({ 'workspace.tool.t3': 'true' });
  expect(register('node-b')).toEqual({
    'workspace.site.t3': 'false',
    'workspace.tool.t3': 'false',
  });
  expect(Object.keys(steps('node-b')).toSorted()).toEqual([
    'workspace.site.clone',
    'workspace.site.t3',
    'workspace.site.tools',
    'workspace.tool.clone',
    'workspace.tool.t3',
    'workspace.tool.tools',
  ]);
});

test('removing a workspace reads its clone, runs the tools and t3 downs, then the clone down', async () => {
  const checkout = makeScratchDirectory('workspace-removal');
  for (const [path, text] of example) {
    mkdirSync(dirname(join(checkout, path)), { recursive: true });
    writeFileSync(join(checkout, path), text);
  }
  const node = async (name: string, tags: string[]) => {
    const composed = await compose(checkout, hostSchema.parse({ name, os: 'debian', tags }));
    const states = Object.fromEntries([...composed.scripts].map(([key, s]) => [key, s.state]));
    const operations = planRun(await scriptsPlanner.plan(composed, new Map(), '/home/user'));
    return { operations, states };
  };
  const kept = await node('node-a', ['dev', 't3']);
  expect(Object.values(kept.states).every((state) => state === 'present')).toBe(true);
  const removing = await node('node-b', ['dev']);
  expect(removing.states).toMatchObject({
    'workspace.site.clone': 'present',
    'workspace.tool.clone': 'absent',
    'workspace.tool.t3': 'absent',
    'workspace.tool.tools': 'absent',
  });
  const tool = removing.operations
    .filter((op) => op.id.includes('workspace.tool.'))
    .map((op) => [op.id, op.requires.toSorted()]);
  expect(tool[0]).toEqual(['scripts.outputs:workspace.tool.clone', []]);
  expect(tool.slice(1, 3).toSorted((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([
    ['scripts.step:workspace.tool.t3', ['scripts.outputs:workspace.tool.clone']],
    ['scripts.step:workspace.tool.tools', ['scripts.outputs:workspace.tool.clone']],
  ]);
  expect(tool[3]).toEqual([
    'scripts.step:workspace.tool.clone',
    ['scripts.step:workspace.tool.t3', 'scripts.step:workspace.tool.tools'],
  ]);
  expect(tool).toHaveLength(4);
});

/** The example checkout, with one more file for `node-a`. */
async function composeWith(path: string, text: string) {
  const checkout = makeScratchDirectory('workspace-shared');
  for (const [file, body] of new Map([...example, [path, text]])) {
    mkdirSync(dirname(join(checkout, file)), { recursive: true });
    writeFileSync(join(checkout, file), body);
  }
  return compose(checkout, hostSchema.parse({ name: 'node-a', os: 'debian', tags: ['dev'] }));
}

test('an absent entry that names a present entry’s checkout is refused before apply, naming both entries and their scopes', async () => {
  const refusal = composeWith(
    'layers/host-node-a/repeats.yaml',
    `workspace:
  entries:
    keep: {dir: work/site, remote: "https://example.com/site.git"}
    retire: {dir: work/site, remote: "https://example.com/site.git", state: absent}
`,
  );
  for (const name of ['clone', 'tools', 't3']) {
    await expect(refusal).rejects.toThrow(
      `step workspace.retire.${name}, from repeats.yaml workspace.entries.retire in host-node-a, is absent, and step workspace.keep.${name}, from repeats.yaml workspace.entries.keep in host-node-a, is present with the same check, account and inputs`,
    );
  }
});

test('two entries that name one folder in different words look unrelated to Handspike, as the guide says', async () => {
  const composed = await composeWith(
    'layers/host-node-a/repeats.yaml',
    `workspace:
  entries:
    keep: {dir: work/site, remote: "https://example.com/site.git"}
    retire: {dir: ./work/site, remote: "https://example.com/site.git", state: absent}
`,
  );
  expect(composed.scripts.get('workspace.retire.clone')?.state).toBe('absent');
  expect(composed.scripts.get('workspace.keep.clone')?.state).toBe('present');
});
