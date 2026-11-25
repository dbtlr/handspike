import { expect, test } from 'bun:test';
/// <reference types="bun" />
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { mockProcess } from '@loomcli/testing';

import { handspike } from '../application.js';

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'handspike-apps-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

const app = (name: string, source: string, bundleId = `id.${name}`) => ({
  name,
  path: `/Applications/${name}.app`,
  bundleId,
  version: '1.0',
  source,
});

const macRepo = () =>
  repo({
    'fleet/hosts/mac.yaml': 'name: mac\nos: darwin\nssh: me@mac\n',
    'layers/base/apps.yaml':
      'casks:\n  - { name: Ghostty, cask: ghostty }\nappStore:\n  - { name: Slack, bundleId: com.slack }\nexternal:\n  - { name: Router, managedBy: team }\n',
    'state/mac/capture.json': JSON.stringify({
      host: 'mac',
      capturedAt: '2026-11-12T00:00:00Z',
      providers: { apps: {} },
    }),
    'state/mac/apps.json': JSON.stringify({
      provider: 'apps',
      status: 'captured',
      summary: '',
      data: {
        apps: [
          app('Zed', 'manual'),
          app('Ghostty', 'cask:ghostty'),
          app('Slack', 'app-store', 'com.slack'),
          app('Router', 'manual'),
        ],
      },
    }),
  });

test('apps for another host lists its last capture, sorted, with how each app is declared', async () => {
  const mock = mockProcess({
    argv: ['apps', 'mac', '--format', 'json'],
    cwd: macRepo(),
    env: { HOME: mkdtempSync(join(tmpdir(), 'h-')) },
  });
  expect(await handspike.run({ process: mock })).toBe(0);
  expect(
    (JSON.parse(mock.stdout.text) as { name: string; declared: string }[]).map((r) => [
      r.name,
      r.declared,
    ]),
  ).toEqual([
    ['Ghostty', 'cask ghostty'],
    ['Router', 'external (team)'],
    ['Slack', 'App Store'],
    ['Zed', 'unmanaged'],
  ]);
  expect(mock.stderr.text).toContain('2026-11-12T00:00:00Z');
});

test('apps for a host never captured says how to capture it', async () => {
  const mock = mockProcess({
    argv: ['apps', 'mac'],
    cwd: repo({ 'fleet/hosts/mac.yaml': 'name: mac\nos: darwin\nssh: me@mac\n' }),
    env: { HOME: mkdtempSync(join(tmpdir(), 'h-')) },
  });
  expect(await handspike.run({ process: mock })).toBe(1);
  expect(mock.stderr.text).toContain('never been captured');
});

test('apps for a host that is not macOS says apps are tracked on macOS only', async () => {
  const mock = mockProcess({
    argv: ['apps', 'box'],
    cwd: repo({ 'fleet/hosts/box.yaml': 'name: box\nos: debian\nssh: me@box\n' }),
    env: { HOME: mkdtempSync(join(tmpdir(), 'h-')) },
  });
  expect(await handspike.run({ process: mock })).toBe(0);
  expect(mock.stderr.text).toContain('macOS only');
});
