/// <reference types="bun" />
import { expect, test } from 'bun:test';

import type { Owner } from './owners.js';
import { githubUrl, parseGithubRepo, repoName, resolveOwners, workspaceName } from './owners.js';

test('the naming rule maps the workspace name to the repo name', () => {
  const cases: [string | undefined, string][] = [
    [undefined, 'api'],
    ['{user}-{name}', 'user-api'],
    ['{name}-svc', 'api-svc'],
  ];
  for (const [naming, expected] of cases) {
    expect(
      repoName({ name: 'o', naming, visibility: 'private', properties: {} }, 'api', 'user'),
    ).toBe(expected);
  }
});

test('owners compose from repositories.yaml, and none is always offered', () => {
  const resolved = resolveOwners({
    repositories: {
      default: 'user',
      owners: [
        { name: 'user' },
        { name: 'org-b', naming: '{user}-{name}', visibility: 'internal' },
      ],
    },
  });
  expect(resolved.default).toBe('user');
  expect(resolved.owners.map((o) => [o.name, o.visibility])).toEqual([
    ['user', 'private'],
    ['org-b', 'internal'],
  ]);
  expect(resolved.choices).toEqual(['user', 'org-b', 'none']);
});

test('with no repositories.yaml, the only owner is none', () => {
  expect(resolveOwners({})).toEqual({ default: 'none', owners: [], choices: ['none'] });
});

test('the remote follows the gh git protocol', () => {
  expect(githubUrl('o', 'r', 'https')).toBe('https://github.com/o/r.git');
  expect(githubUrl('o', 'r', 'ssh')).toBe('git@github.com:o/r.git');
});

test('a GitHub repo is read from an https or ssh URL, or owner/repo', () => {
  const cases: [string, { owner: string; repo: string } | null][] = [
    ['https://github.com/Org-B/user-ada', { owner: 'Org-B', repo: 'user-ada' }],
    ['https://github.com/o/r.git', { owner: 'o', repo: 'r' }],
    ['git@github.com:o/r.git', { owner: 'o', repo: 'r' }],
    ['o/r', { owner: 'o', repo: 'r' }],
    ['https://gitlab.com/o/r', null],
    ['r', null],
  ];
  for (const [input, expected] of cases) {
    expect(parseGithubRepo(input)).toEqual(expected);
  }
});

test('the workspace name undoes the owner naming rule, and keeps the repo name when the rule does not match', () => {
  const owner: Owner = {
    name: 'o',
    naming: '{user}-{name}',
    visibility: 'private',
    properties: {},
  };
  const cases: [Owner | undefined, string, string][] = [
    [owner, 'user-ada', 'ada'],
    [owner, 'USER-ada', 'ada'],
    [owner, 'other-ada', 'other-ada'],
    [{ ...owner, naming: undefined }, 'user-ada', 'user-ada'],
    [undefined, 'tool', 'tool'],
  ];
  for (const [o, repo, expected] of cases) {
    expect(workspaceName(o, repo, 'user')).toBe(expected);
  }
});
