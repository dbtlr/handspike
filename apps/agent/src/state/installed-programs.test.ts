import type { Child, ChildExit, Host } from '@loomcli/core';
import { expect, test } from 'vite-plus/test';

import {
  buildTargetOf,
  cliBeside,
  ownBinaryOf,
  readInstalledVersions,
} from './installed-programs.js';

const empty = { bytes: new Uint8Array(), text: '' };
const answer = (text: string): ChildExit => ({
  code: 0,
  kind: 'exited',
  stderr: empty,
  stdout: { bytes: new TextEncoder().encode(text), text },
});

// A spawn that answers each command with its script, throws for a command with none, and never
// ends for a script that is `'hang'` until it is killed.
function scriptedSpawn(scripts: Record<string, ChildExit | 'hang'>): {
  spawn: Host['spawn'];
  asked: string[];
} {
  const asked: string[] = [];
  const spawn: Host['spawn'] = (command) => {
    asked.push(command);
    const script = scripts[command];
    if (script === undefined) {
      throw new Error(`no program ${command}`);
    }
    const { promise: exited, resolve } = Promise.withResolvers<ChildExit>();
    if (script !== 'hang') {
      resolve(script);
    }
    const child: Child = {
      abandon: () => resolve({ kind: 'abandoned', stderr: empty, stdout: empty }),
      exited,
      kill: () => {},
    };
    return child;
  };
  return { asked, spawn };
}

const release = (asset?: string): Host['release'] => ({
  build: 'distributed',
  release: {
    channel: 'stable',
    repository: 'example/handspike',
    version: '1.2.0',
    ...(asset === undefined ? {} : { asset }),
  },
});

test('the Agent own binary is the program that starts alone, and none for a runtime with a script', () => {
  expect(ownBinaryOf({ program: ['/home/user/.local/bin/handspike-agent'] })).toBe(
    '/home/user/.local/bin/handspike-agent',
  );
  expect(ownBinaryOf({ program: ['/usr/bin/bun', '/work/main.ts'] })).toBeUndefined();
});

test('the CLI is the file named handspike beside the Agent binary', () => {
  expect(cliBeside('/home/user/.local/bin/handspike-agent')).toBe(
    '/home/user/.local/bin/handspike',
  );
});

test('both programs are asked, and their versions read', async () => {
  const { asked, spawn } = scriptedSpawn({
    '/bin/a/handspike': answer('handspike v1.2.0\n'),
    '/bin/a/handspike-agent': answer('handspike-agent v1.2.0\n'),
  });
  expect(
    await readInstalledVersions({ program: ['/bin/a/handspike-agent'], spawn }, '1.2.0'),
  ).toEqual({ cli: '1.2.0', installedAgent: '1.2.0', running: '1.2.0' });
  expect(asked.toSorted()).toEqual(['/bin/a/handspike', '/bin/a/handspike-agent']);
});

test('a CLI that is missing, or at another version, is read as such', async () => {
  const missing = scriptedSpawn({ '/bin/a/handspike-agent': answer('handspike-agent v1.2.0') });
  expect(
    (
      await readInstalledVersions(
        { program: ['/bin/a/handspike-agent'], spawn: missing.spawn },
        '1.2.0',
      )
    ).cli,
  ).toBeUndefined();
  const other = scriptedSpawn({
    '/bin/a/handspike': answer('handspike v1.1.0'),
    '/bin/a/handspike-agent': answer('handspike-agent v1.2.0'),
  });
  expect(
    (
      await readInstalledVersions(
        { program: ['/bin/a/handspike-agent'], spawn: other.spawn },
        '1.2.0',
      )
    ).cli,
  ).toBe('1.1.0');
});

test('a CLI that does not answer in time states no version', async () => {
  const { spawn } = scriptedSpawn({
    '/bin/a/handspike': 'hang',
    '/bin/a/handspike-agent': answer('handspike-agent v1.2.0'),
  });
  const versions = await readInstalledVersions(
    { program: ['/bin/a/handspike-agent'], spawn },
    '1.2.0',
    20,
  );
  expect(versions).toEqual({ cli: undefined, installedAgent: '1.2.0', running: '1.2.0' });
});

test('with no binary of its own the Agent asks no program', async () => {
  const { asked, spawn } = scriptedSpawn({});
  expect(
    await readInstalledVersions({ program: ['/usr/bin/bun', '/w/main.ts'], spawn }, '1.2.0'),
  ).toEqual({
    cli: undefined,
    installedAgent: undefined,
    running: '1.2.0',
  });
  expect(asked).toEqual([]);
});

test.each([
  ['handspike-agent-linux-x64-musl', 'linux-x64-musl'],
  ['handspike-agent-darwin-arm64', 'darwin-arm64'],
])('the asset %s names the build target %s', (asset, target) => {
  expect(buildTargetOf({ release: release(asset) })).toBe(target);
});

test.each([
  ['a build with no release facts', { release: { build: 'source' } } as const],
  ['a release with no asset', { release: release() }],
  ['an asset of another name', { release: release('other-linux-x64') }],
  ['an asset with no platform', { release: release('handspike-agent-') }],
])('%s has no known build target', (_name, host) => {
  expect(buildTargetOf(host)).toBeUndefined();
});
