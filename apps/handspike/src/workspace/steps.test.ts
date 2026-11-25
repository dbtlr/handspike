/// <reference types="bun" />
import { expect, test } from 'bun:test';

import { planSteps, WorkspaceConflictError } from './steps.js';
import type { NewWorkspace, Observed } from './steps.js';

const url = 'https://github.com/org-b/user-api.git';
const github = {
  owner: 'org-b',
  repo: 'user-api',
  url,
  isUser: false,
  visibility: 'internal',
  description: '',
  properties: {},
};
const ws: NewWorkspace = {
  name: 'api',
  dir: '/h/workspaces/api',
  github,
  t3: null,
  templates: [],
  tools: [],
  data: {},
};
const fresh: Observed = {
  dir: false,
  git: false,
  commit: false,
  origin: null,
  upstream: false,
  entry: undefined,
  githubRepo: false,
  t3Project: false,
  rendered: [],
  tools: [],
  miseReady: null,
};
const pending = (seen: Observed, w: NewWorkspace = ws): string[] =>
  planSteps(w, seen)
    .filter((s) => !s.done)
    .map((s) => s.id);

test('a fresh workspace runs every step, local ones before GitHub', () => {
  expect(pending(fresh)).toEqual([
    'create-folder',
    'git-init',
    'first-commit',
    'declare',
    'create-repo',
    'set-origin',
    'push',
    'record-remote',
  ]);
});

test('owner none stops after the local steps', () => {
  expect(pending(fresh, { ...ws, github: null })).toEqual([
    'create-folder',
    'git-init',
    'first-commit',
    'declare',
  ]);
});

test('a rerun continues from the first step not yet done', () => {
  const cases: [Partial<Observed>, string[]][] = [
    [
      { dir: true, git: true, commit: true },
      ['declare', 'create-repo', 'set-origin', 'push', 'record-remote'],
    ],
    [
      { dir: true, git: true, commit: true, entry: { remote: null } },
      ['create-repo', 'set-origin', 'push', 'record-remote'],
    ],
    [
      {
        dir: true,
        git: true,
        commit: true,
        entry: { remote: null },
        githubRepo: true,
        origin: url,
      },
      ['push', 'record-remote'],
    ],
    // The ssh form of the same repo counts as the same origin.
    [
      {
        dir: true,
        git: true,
        commit: true,
        entry: { remote: null },
        githubRepo: true,
        origin: 'git@github.com:org-b/user-api.git',
        upstream: true,
      },
      ['record-remote'],
    ],
    [
      {
        dir: true,
        git: true,
        commit: true,
        entry: { remote: url },
        githubRepo: true,
        origin: url,
        upstream: true,
      },
      [],
    ],
  ];
  for (const [seen, expected] of cases) {
    expect(pending({ ...fresh, ...seen })).toEqual(expected);
  }
});

test('handspike refuses to adopt what it did not create', () => {
  const cases: [Partial<Observed>, NewWorkspace, RegExp][] = [
    [{ githubRepo: true }, ws, /already exists on GitHub/],
    [
      { dir: true, git: true, origin: 'https://github.com/someone/else.git' },
      ws,
      /has origin https:\/\/github.com\/someone\/else.git/,
    ],
    [{ entry: { remote: 'https://github.com/someone/else.git' } }, ws, /already declared/],
    [{ entry: { remote: url } }, { ...ws, github: null }, /already declared/],
  ];
  for (const [seen, w, message] of cases) {
    expect(() => planSteps(w, { ...fresh, ...seen })).toThrow(WorkspaceConflictError);
    expect(() => planSteps(w, { ...fresh, ...seen })).toThrow(message);
  }
});

test('on a host with t3, adding the T3 Code project is the last step, after the remote is recorded', () => {
  const withT3 = { ...ws, t3: '/h/.t3/bin/t3' };
  expect(pending(fresh, withT3).slice(-2)).toEqual(['record-remote', 't3-project']);
  expect(pending(fresh, { ...withT3, github: null }).slice(-2)).toEqual(['declare', 't3-project']);
  expect(pending({ ...fresh, t3Project: true }, withT3)).not.toContain('t3-project');
});

test('templates render into the new git repo, tools are added, and mise is set up before the first commit', () => {
  const common = { name: 'common', source: '/t/common', description: '' };
  const bun = { name: 'bun', source: '/t/bun', description: '' };
  const withTemplates = { ...ws, github: null, templates: [common, bun], tools: ['node@24'] };
  expect(pending(fresh, withTemplates)).toEqual([
    'create-folder',
    'git-init',
    'render-template',
    'render-template',
    'add-tools',
    'mise-setup',
    'first-commit',
    'declare',
  ]);
  const cases: [Partial<Observed>, string[]][] = [
    // common rendered, bun not yet: mise may still get a config.
    [{ dir: true, rendered: ['common'] }, ['render-template', 'add-tools', 'mise-setup']],
    // Everything rendered and the tool listed, but mise not trusted yet.
    [{ dir: true, rendered: ['common', 'bun'], tools: ['node'], miseReady: false }, ['mise-setup']],
    [{ dir: true, rendered: ['common', 'bun'], tools: ['node'], miseReady: true }, []],
  ];
  for (const [seen, expected] of cases) {
    expect(
      pending(
        { ...fresh, git: true, commit: true, entry: { remote: null }, ...seen },
        withTemplates,
      ),
    ).toEqual(expected);
  }
  // A workspace with no mise config, once rendered, has nothing for mise to do.
  expect(
    pending(
      {
        ...fresh,
        dir: true,
        git: true,
        commit: true,
        entry: { remote: null },
        rendered: ['common'],
      },
      { ...withTemplates, templates: [common], tools: [] },
    ),
  ).toEqual([]);
});
