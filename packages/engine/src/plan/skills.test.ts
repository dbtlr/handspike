import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import type { CaptureContext, CaptureOutcome } from '../capture/types.js';
import type { RunResult } from '../executor/executor.js';
import { scriptedExecutor } from '../executor/scripted.js';
import type { Host } from '../fleet/schema.js';
import { skillsCommand } from '../formulas/skills.js';
import { compose } from '../layers/compose.js';
import { skills as skillsProvider } from '../providers/skills.js';
import { plan } from './index.js';

const host: Host = {
  name: 'mac',
  os: 'darwin',
  roles: [],
  access: 'admin',
  lifecycle: 'long-lived',
  harnesses: ['claude'],
  tags: [],
  grants: [],
};

/** The home folder of the Node a test plans for. */
const nodeHome = '/home/user';

function files(root: string, contents: Record<string, string>): string {
  for (const [path, text] of Object.entries(contents)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const harness = (skills: string[]): [string, CaptureOutcome] => [
  'harness.claude',
  {
    provider: 'harness.claude',
    status: 'captured',
    summary: '',
    data: {
      version: '1',
      settings: { values: {} },
      instructions: { exists: false, path: '' },
      skills: skills.map((name) => ({
        name,
        path: `~/.claude/skills/${name}`,
        linkTo: `~/.agents/skills/${name}`,
        sha256: 'h',
        description: null,
      })),
      marketplaces: {},
      plugins: {},
      mcpServers: {},
      extras: { cliOnPath: true },
    },
  },
];

/** The skills provider's capture of a home whose lock holds `lock`, where `skills check -g` gives `check`. */
async function capture(lock: Record<string, string>, check: RunResult) {
  const home = files(realpathSync(makeScratchDirectory('skills-plan')), {
    '.agents/.skill-lock.json': JSON.stringify({
      skills: Object.fromEntries(Object.entries(lock).map(([n, source]) => [n, { source }])),
    }),
  });
  const calls: unknown[] = [];
  const outcome = await skillsProvider.capture({
    host,
    home,
    executor: scriptedExecutor(home),
    env: {},
    run: async (program: string, args: readonly string[], options: unknown) => {
      calls.push([program, args, options]);
      return check;
    },
    workspaceRoot: '~/workspaces',
    files: [],
  } as unknown as CaptureContext);
  return { outcome: { provider: 'skills', ...outcome } as CaptureOutcome, calls, home };
}

const outdated = (...names: string[]): RunResult => ({
  code: 1,
  stdout: `${names.map((n) => `↑ ${n} has an update`).join('\n')}\n\n${names.length} skill(s) can be updated; run npx skills update to install\n`,
  stderr: '',
});

test('an update of a skill nothing declares plans no update, and one of a declared skill does', async () => {
  const composed = await compose(
    files(makeScratchDirectory('skills-repo'), {
      'layers/base/skills.yaml': 'install:\n  - { name: grilling, source: a/b }\n',
    }),
    host,
  );
  const lock = { grilling: 'a/b', stranger: 'c/d' };
  const only = await capture(lock, outdated('stranger'));
  // The capture runs the CLI as the formula does.
  const { program, args, env } = skillsCommand(['check', '-g']);
  expect(only.calls).toEqual([[program, args, { cwd: only.home, env }]]);
  const quiet = await plan(
    composed,
    new Map([['skills', only.outcome], harness(['grilling'])]),
    ['skills'],
    nodeHome,
  );
  expect(quiet.filter((c) => c.op !== undefined)).toEqual([]);

  const both = await capture(lock, outdated('grilling', 'stranger'));
  const changes = await plan(
    composed,
    new Map([['skills', both.outcome], harness(['grilling'])]),
    ['skills'],
    nodeHome,
  );
  expect(changes.flatMap((c) => (c.op === undefined ? [] : [c.op.id]))).toEqual([
    'skills.latest:global',
  ]);
  expect(quiet.some((c) => c.item === 'skills')).toBe(false);
});

test('a check the capture cannot read plans no update', async () => {
  const composed = await compose(
    files(makeScratchDirectory('skills-repo'), {
      'layers/base/skills.yaml': 'install:\n  - { name: grilling, source: a/b }\n',
    }),
    host,
  );
  const { outcome } = await capture(
    { grilling: 'a/b' },
    {
      code: 0,
      stdout: '✗ Failed to check skills from a/b\n✓ All global skills are up to date\n',
      stderr: '',
    },
  );
  const changes = await plan(
    composed,
    new Map([['skills', outcome], harness(['grilling'])]),
    ['skills'],
    nodeHome,
  );
  expect(changes.filter((c) => c.op !== undefined)).toEqual([]);
});

test('skills.latest leaves out a declared skill that a repo skill replaces', async () => {
  const composed = await compose(
    files(makeScratchDirectory('skills-repo'), {
      'layers/base/skills.yaml':
        'install:\n  - { name: grilling, source: a/b }\n  - { name: shaping, source: a/b }\n',
      'agents/skills/shaping/SKILL.md': '---\nname: shaping\n---\nmine\n',
    }),
    host,
  );
  const { outcome } = await capture({ grilling: 'a/b' }, outdated('grilling', 'shaping'));
  const changes = await plan(
    composed,
    new Map([['skills', outcome], harness(['grilling'])]),
    ['skills'],
    nodeHome,
  );
  const latest = changes.find((c) => c.op?.formula === 'skills.latest');
  expect(latest?.op?.inputs).toEqual({ skills: ['grilling'] });
});

test('removing a CLI copy requires the skills CLI in mise when a layer declares a CLI skill', async () => {
  const composed = await compose(
    files(makeScratchDirectory('skills-repo'), {
      'layers/base/skills.yaml': 'install:\n  - { name: grilling, source: a/b }\n',
      'agents/skills/shaping/SKILL.md': '---\nname: shaping\n---\nmine\n',
    }),
    host,
  );
  const { outcome } = await capture({ grilling: 'a/b', shaping: 'a/b' }, outdated());
  const changes = await plan(
    composed,
    new Map([['skills', outcome], harness(['grilling'])]),
    ['harness.claude'],
    nodeHome,
  );
  const removal = changes.find((c) => c.op?.id === 'skills.cli-skill:shaping');
  expect(removal?.op?.requires).toEqual(['mise.tool:npm:skills']);
});

test('a folder in a harness that cannot be the CLI copy does not count as the skill installed there', async () => {
  const composed = await compose(
    files(makeScratchDirectory('skills-repo'), {
      'layers/base/skills.yaml': 'install:\n  - { name: grilling, source: a/b }\n',
    }),
    host,
  );
  const { outcome } = await capture(
    { grilling: 'a/b' },
    { code: 0, stdout: '✓ All global skills are up to date\n', stderr: '' },
  );
  const withFolder = (over: { linkTo: string | null; managed: boolean }) => {
    const [provider, captured] = harness(['grilling']);
    const data = (captured as { data: { skills: Record<string, unknown>[] } }).data;
    data.skills = data.skills.map((s) => ({ ...s, ...over }));
    return [provider, captured] as [string, CaptureOutcome];
  };
  const planned = async (over: { linkTo: string | null; managed: boolean }) =>
    (
      await plan(composed, new Map([['skills', outcome], withFolder(over)]), ['skills'], nodeHome)
    ).flatMap((c) => (c.op === undefined ? [] : [c.op.id]));
  // A folder handspike installed is not the CLI's copy: the install is planned, and the formula's
  // probe then says what is there.
  expect(await planned({ linkTo: null, managed: true })).toEqual(['skills.cli-skill:grilling']);
  // Any other folder or link of the skill's name counts, wherever a link leads: the planner
  // does not judge where links go.
  expect(await planned({ linkTo: '~/elsewhere/grilling', managed: false })).toEqual([]);
  expect(await planned({ linkTo: '~/.agents/skills/grilling', managed: false })).toEqual([]);
  expect(await planned({ linkTo: null, managed: false })).toEqual([]);
});

test('a skill source declared in full under the home folder matches the captured ~/ source', async () => {
  const declaring = (source: string) =>
    compose(
      files(makeScratchDirectory('skills-repo'), {
        'layers/base/skills.yaml': `install:\n  - { name: grilling, source: "${source}" }\n`,
      }),
      host,
    );
  const upToDate = { code: 0, stdout: '✓ All global skills are up to date\n', stderr: '' };
  // Capture records the source in the `~/` form.
  const { outcome } = await capture({ grilling: '~/src/skills' }, upToDate);
  const observations = new Map([['skills', outcome], harness(['grilling'])]);
  const planned = async (source: string) =>
    (await plan(await declaring(source), observations, ['skills'], nodeHome)).map((c) => c.action);
  expect(await planned('/home/user/src/skills')).toEqual([]);
  expect(await planned('~/src/skills')).toEqual([]);
  expect(await planned('/home/other/src/skills')).toEqual(['update']);
});
