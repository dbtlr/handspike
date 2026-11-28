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
