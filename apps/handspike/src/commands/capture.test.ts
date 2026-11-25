import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { mockProcess } from '@loomcli/testing';
import { expect, test } from 'vite-plus/test';

import { handspike } from '../application.js';

test('capture writes a state file per provider on a host with no tools installed', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'handspike-repo-'));
  const home = mkdtempSync(join(tmpdir(), 'handspike-home-'));
  mkdirSync(join(repo, 'fleet', 'hosts'), { recursive: true });
  writeFileSync(
    join(repo, 'fleet', 'hosts', 'box.yaml'),
    'name: box\nos: debian\nharnesses: [claude]\n',
  );
  mkdirSync(join(home, '.config', 'handspike'), { recursive: true });
  writeFileSync(join(home, '.config', 'handspike', 'host'), 'box\n');
  writeFileSync(join(home, '.bashrc'), 'alias ll="ls -l"\n');

  const mock = mockProcess({
    argv: ['capture', '--format', 'json'],
    cwd: repo,
    env: { HOME: home },
  });
  expect(await handspike.run({ process: mock })).toBe(0);

  const statuses = Object.fromEntries(
    (JSON.parse(mock.stdout.text) as { provider: string; status: string }[]).map((o) => [
      o.provider,
      o.status,
    ]),
  );
  expect(statuses).toEqual({
    handspike: 'captured',
    shell: 'captured',
    files: 'captured',
    git: 'absent',
    mise: 'absent',
    'packages.brew': 'absent',
    apps: 'skipped',
    workspaces: 'captured',
    skills: 'absent',
    'harness.claude': 'absent',
    'harness.codex': 'absent',
    'harness.opencode': 'absent',
    'harness.grok': 'absent',
    'harness.antigravity': 'absent',
  });
  const state = join(repo, 'state', 'box');
  expect(JSON.parse(readFileSync(join(state, 'capture.json'), 'utf8'))).toMatchObject({
    host: 'box',
  });
  expect(readFileSync(join(state, 'shell.json'), 'utf8')).toContain('~/.bashrc');
  expect(existsSync(join(state, 'apps.json'))).toBe(true);
});

test('capture of another host explains that remote capture is not built yet', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'handspike-repo-'));
  mkdirSync(join(repo, 'fleet', 'hosts'), { recursive: true });
  writeFileSync(join(repo, 'fleet', 'hosts', 'box.yaml'), 'name: box\nos: debian\nssh: me@box\n');
  const mock = mockProcess({
    argv: ['capture', '--host', 'box'],
    cwd: repo,
    env: { HOME: mkdtempSync(join(tmpdir(), 'h-')) },
  });
  expect(await handspike.run({ process: mock })).toBe(1);
  expect(mock.stderr.text).toContain(
    'box is not this Node. Handspike captures only the Node it runs on for now; run handspike capture on box.',
  );
});
