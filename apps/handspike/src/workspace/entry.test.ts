import { expect, test } from 'bun:test';
/// <reference types="bun" />
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { declareWorkspace, declaredEntry } from './entry.js';

function repoWith(text: string | null): string {
  const repo = mkdtempSync(join(tmpdir(), 'handspike-entry-'));
  if (text !== null) {
    mkdirSync(join(repo, 'layers', 'base'), { recursive: true });
    writeFileSync(join(repo, 'layers', 'base', 'workspaces.yaml'), text);
  }
  return repo;
}
const file = (repo: string) =>
  readFileSync(join(repo, 'layers', 'base', 'workspaces.yaml'), 'utf8');

test('declaring adds an entry and keeps the file comments', async () => {
  const repo = repoWith(
    '# Workspaces.\nroot: ~/workspaces\nrepos:\n  - { name: ccm, remote: https://x/ccm.git }\n',
  );
  await declareWorkspace(repo, 'api', null);
  expect(file(repo)).toBe(
    '# Workspaces.\nroot: ~/workspaces\nrepos:\n  - { name: ccm, remote: https://x/ccm.git }\n  - { name: api, remote: null }\n',
  );
  expect(await declaredEntry(repo, 'api')).toEqual({ remote: null });
});

test('declaring again records the remote on the existing entry', async () => {
  const repo = repoWith('root: ~/workspaces\nrepos:\n  - { name: api, remote: null }\n');
  await declareWorkspace(repo, 'api', 'https://x/api.git');
  expect(file(repo)).toBe(
    'root: ~/workspaces\nrepos:\n  - { name: api, remote: https://x/api.git }\n',
  );
});

test('a missing workspaces.yaml is created', async () => {
  const repo = repoWith(null);
  expect(await declaredEntry(repo, 'api')).toBeUndefined();
  await declareWorkspace(repo, 'api', null);
  expect(file(repo)).toBe('repos:\n  - { name: api, remote: null }\n');
});
