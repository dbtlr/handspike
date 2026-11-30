import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { mockProcess } from '@loomcli/testing';
import { expect, test } from 'vite-plus/test';

import { handspike } from '../application.js';

test('plan in JSON shows no declared secret and no operation', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'handspike-repo-'));
  const home = mkdtempSync(join(tmpdir(), 'handspike-home-'));
  const files: Record<string, string> = {
    [join(repo, 'fleet/hosts/box.yaml')]: 'name: box\nos: debian\nharnesses: [claude]\n',
    [join(repo, 'layers/base/harnesses/claude/settings.yaml')]:
      'env:\n  API_TOKEN: example-token-value\n',
    [join(home, '.config/handspike/host')]: 'box\n',
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  const mock = mockProcess({
    argv: ['plan', '--only', 'harness.claude', '--format', 'json'],
    cwd: repo,
    env: { HOME: home },
  });
  expect(await handspike.run({ process: mock })).toBe(0);
  const rows = JSON.parse(mock.stdout.text) as Record<string, unknown>[];
  expect(rows.map((r) => r.item)).toContain('settings.env.API_TOKEN');
  expect(rows.every((r) => !('op' in r))).toBe(true);
  expect(mock.stdout.text).not.toContain('example-token-value');
});

/** A fleet repo with this machine as `box` and a stored git capture for `stored`, and this machine's home. */
function fleetWithStoredGit(
  stored: string,
  declared: (home: string) => string,
  found: (home: string) => string[],
) {
  const repo = mkdtempSync(join(tmpdir(), 'handspike-repo-'));
  const home = mkdtempSync(join(tmpdir(), 'handspike-home-'));
  const files: Record<string, string> = {
    [join(repo, 'fleet/hosts/box.yaml')]: 'name: box\nos: debian\n',
    [join(repo, 'fleet/hosts/other.yaml')]: 'name: other\nos: debian\n',
    [join(repo, 'layers/base/gitconfig.yaml')]: `core: { excludesFile: "${declared(home)}" }\n`,
    [join(repo, `state/${stored}/capture.json`)]: JSON.stringify({
      host: stored,
      capturedAt: '2026-01-01T00:00:00Z',
      providers: { git: { status: 'captured', summary: '' } },
    }),
    [join(repo, `state/${stored}/git.json`)]: JSON.stringify({
      provider: 'git',
      status: 'captured',
      summary: '',
      data: { values: { 'core.excludesfile': found(home) } },
    }),
    [join(home, '.config/handspike/host')]: 'box\n',
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  return { repo, home };
}

async function plannedItems(repo: string, home: string, args: string[]): Promise<unknown[]> {
  const mock = mockProcess({
    argv: ['plan', '--only', 'git', '--format', 'json', ...args],
    cwd: repo,
    env: { HOME: home },
  });
  expect(await handspike.run({ process: mock })).toBe(0);
  return (JSON.parse(mock.stdout.text) as Record<string, unknown>[]).map((r) => r.item);
}

test("plan for another Node compares as written, since its stored capture does not record that Node's home", async () => {
  // The path is under this machine's home, but not under the other Node's, so capture kept it in full.
  const path = (home: string) => `${home}/shared/.gitignore`;
  const { repo, home } = fleetWithStoredGit('other', path, (h) => [path(h)]);
  expect(await plannedItems(repo, home, ['--host', 'other'])).toEqual([]);
});

test("plan --from-state for this Node compares in the ~/ form, since its capture is this machine's", async () => {
  const { repo, home } = fleetWithStoredGit(
    'box',
    (h) => `${h}/.gitignore`,
    () => ['~/.gitignore'],
  );
  expect(await plannedItems(repo, home, ['--from-state'])).toEqual([]);
});
