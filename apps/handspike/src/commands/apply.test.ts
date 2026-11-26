import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { mockProcess } from '@loomcli/testing';
import { expect, test } from 'vite-plus/test';

import { handspike } from '../application.js';

function machine(): { repo: string; home: string } {
  const repo = mkdtempSync(join(tmpdir(), 'handspike-repo-'));
  const home = mkdtempSync(join(tmpdir(), 'handspike-home-'));
  const files: Record<string, string> = {
    [join(repo, 'fleet/hosts/box.yaml')]: 'name: box\nos: debian\n',
    [join(repo, 'layers/base/shell/zshrc/50-mise.zsh')]: 'eval "$(mise activate zsh)"\n',
    [join(home, '.config/handspike/host')]: 'box\n',
    [join(home, '.zshrc')]: 'old\n',
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  return { repo, home };
}

const programs = { zsh: () => ({}), bash: () => ({}) };

test('apply --yes writes the owned file, backs up the old one, and recaptures', async () => {
  const { repo, home } = machine();
  const mock = mockProcess({
    argv: ['apply', '--yes', '--format', 'json'],
    cwd: repo,
    env: { HOME: home },
    programs,
  });
  expect(await handspike.run({ process: mock })).toBe(0);
  expect(JSON.parse(mock.stdout.text)).toEqual([
    expect.objectContaining({ operation: 'write ~/.zshrc', status: 'completed' }),
  ]);
  expect(readFileSync(join(home, '.zshrc'), 'utf8')).toContain(
    '# --- base/shell/zshrc/50-mise.zsh',
  );
  const backups = join(home, '.local/state/handspike/backups');
  const [stamp] = readdirSync(backups);
  expect(readFileSync(join(backups, stamp ?? '', 'home', '.zshrc'), 'utf8')).toBe('old\n');
  expect(mock.stderr.text).toContain('now matches its layers');
  expect(existsSync(join(repo, 'state/box/shell.json'))).toBe(true);
});

test('apply counts the operations that failed, and leaves their files as they were', async () => {
  const { repo, home } = machine();
  const mock = mockProcess({
    argv: ['apply', '--yes', '--format', 'json'],
    cwd: repo,
    env: { HOME: home },
    programs: { ...programs, zsh: () => ({ code: 1, stderr: 'zsh: parse error' }) },
  });
  expect(await handspike.run({ process: mock })).toBe(1);
  expect(JSON.parse(mock.stdout.text)).toEqual([
    expect.objectContaining({ operation: 'write ~/.zshrc', status: 'failed' }),
  ]);
  expect(mock.stderr.text).toContain(
    '1 operations failed; see the table for why. The others completed.',
  );
  expect(readFileSync(join(home, '.zshrc'), 'utf8')).toBe('old\n');
});

test('apply off a terminal without --yes changes nothing', async () => {
  const { repo, home } = machine();
  const mock = mockProcess({ argv: ['apply'], cwd: repo, env: { HOME: home }, programs });
  expect(await handspike.run({ process: mock })).toBe(2);
  expect(mock.stderr.text).toContain('--yes');
  expect(readFileSync(join(home, '.zshrc'), 'utf8')).toBe('old\n');
});

test('apply to another host explains that remote apply is not built yet', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'handspike-repo-'));
  mkdirSync(join(repo, 'fleet', 'hosts'), { recursive: true });
  writeFileSync(join(repo, 'fleet', 'hosts', 'box.yaml'), 'name: box\nos: debian\nssh: me@box\n');
  const mock = mockProcess({
    argv: ['apply', '--host', 'box', '--yes'],
    cwd: repo,
    env: { HOME: mkdtempSync(join(tmpdir(), 'h-')) },
  });
  expect(await handspike.run({ process: mock })).toBe(1);
  expect(mock.stderr.text).toContain(
    'box is not this Node. Handspike applies only on the Node it runs on for now; run handspike apply on box.',
  );
});
