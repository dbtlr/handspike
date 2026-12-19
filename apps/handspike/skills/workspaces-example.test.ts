import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, describe, expect, test } from 'vite-plus/test';

import { effectiveRecipes } from '../evals/recipes/effective.js';
import { skillExample } from './examples.js';

const example = skillExample('references/workspaces.md').files;
type Body = { check: string; apply: string };
const declared = Bun.YAML.parse(example.get('layers/base/repeats.yaml') ?? '') as {
  workspace?: { steps?: { t3?: Body } };
};
const step: Body = declared.workspace?.steps?.t3 ?? { check: 'exit 99', apply: 'exit 99' };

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

function run(body: string, register = 'true') {
  const ran = Bun.spawnSync(['/bin/bash', '--noprofile', '--norc', '-c', body], {
    cwd: home,
    env: { HOME: home, PATH: '/usr/bin:/bin', DIR: 'work/tool', REGISTER: register },
    timeout: 5000,
  });
  return { code: ran.exitCode, calls: existsSync(calls) ? readFileSync(calls, 'utf8').trim() : '' };
}

beforeEach(() => {
  mkdirSync(join(home, 'work/tool'), { recursive: true });
  program('t3', 'exit 0');
  program('curl', 'cat "$HOME/snapshot"');
});

test('a Node that has not opted in makes no request', () => {
  expect(run(step.check, 'false')).toEqual({ code: 0, calls: '' });
});

test('apply only adds the workspace project', () => {
  expect(run(step.apply)).toEqual({ code: 0, calls: 't3 project add work/tool' });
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
