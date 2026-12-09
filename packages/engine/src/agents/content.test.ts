import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { hashFiles } from '../capture/files.js';
import { hashDir } from '../fleet/disk.js';
import { loadAgentContent } from './content.js';

function repo(files: Record<string, string>): string {
  const dir = makeScratchDirectory('agents');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

test('a repo without agents/ has no rules and no skills', async () => {
  expect(await loadAgentContent(repo({}))).toEqual({ rules: [], skills: [] });
});

test('rules sort by order, then by file name', async () => {
  const content = await loadAgentContent(
    repo({
      'agents/rules/b.md': '---\norder: 10\n---\nB',
      'agents/rules/a.md': '---\norder: 10\n---\nA',
      'agents/rules/z.md': '---\norder: 05\n---\nZ',
    }),
  );
  expect(content.rules.map((r) => r.body)).toEqual(['Z', 'A', 'B']);
});

test('a rule without an order, or a target handspike does not know, is rejected with its path', async () => {
  await expect(loadAgentContent(repo({ 'agents/rules/a.md': 'no front matter' }))).rejects.toThrow(
    'agents/rules/a.md',
  );
  await expect(
    loadAgentContent(
      repo({ 'agents/rules/a.md': '---\norder: 1\ntargets:\n  harnesses: [cursor]\n---\n' }),
    ),
  ).rejects.toThrow();
  await expect(
    loadAgentContent(repo({ 'agents/rules/a.md': '---\norder: 1\ntargets:\n  team: [x]\n---\n' })),
  ).rejects.toThrow();
});

test('a skill keeps its files and loses only its targets block, folded values included', async () => {
  const content = await loadAgentContent(
    repo({
      'agents/skills/s/SKILL.md':
        '---\ntargets:\n  tags: [agent-runner]\n  os: [darwin]\nname: s\ndescription: >-\n  two\n  lines\n---\n\n# S\n',
      'agents/skills/s/refs/a.md': 'ref',
    }),
  );
  const [skill] = content.skills;
  expect(skill?.targets).toEqual({ tags: ['agent-runner'], os: ['darwin'] });
  expect(skill?.files.get('SKILL.md')?.toString()).toBe(
    '---\nname: s\ndescription: >-\n  two\n  lines\n---\n\n# S\n',
  );
  expect([...(skill?.files.keys() ?? [])]).toEqual(['SKILL.md', 'refs/a.md']);
});

test('a skill whose name differs from its folder is rejected', async () => {
  await expect(
    loadAgentContent(repo({ 'agents/skills/s/SKILL.md': '---\nname: t\n---\n' })),
  ).rejects.toThrow('must match its folder');
});

test('hashFiles matches hashDir of a folder holding the same files', async () => {
  const dir = repo({ 'a/x': '1', 'a-b': '2', 'a.c/y': '3', B: '4' });
  const files = new Map(
    [
      ['a-b', '2'],
      ['B', '4'],
      ['a.c/y', '3'],
      ['a/x', '1'],
    ].map(([k, v]) => [k as string, Buffer.from(v as string)]),
  );
  expect(hashFiles(files)).toBe(await hashDir(dir));
});
