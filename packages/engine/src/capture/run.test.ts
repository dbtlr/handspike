import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { processHandle } from '@loomcli/core';
import type { Host as LoomHost } from '@loomcli/core';
import { expect, test } from 'vite-plus/test';

import type { Host } from '../fleet/schema.js';
import { git } from '../providers/git.js';
import { capture, captureContext } from './run.js';
import type { Provider } from './types.js';

const node: Host = {
  access: 'admin',
  harnesses: [],
  lifecycle: 'long-lived',
  name: 'node-a',
  os: 'debian',
  roles: [],
  tags: [],
};

/** Loom's host over real programs, with only `bin` on the PATH. */
function realHost(home: string, bin: string): LoomHost {
  const handle = processHandle();
  return {
    home,
    env: { PATH: bin },
    spawn: (command, args, options) =>
      handle.spawn(command, args, {
        ...options,
        cwd: options?.cwd ?? '/',
        env: options?.env ?? {},
      }),
  } as Partial<LoomHost> as LoomHost;
}

/** A git that answers `--version` and hangs on everything else. */
function hangingGit(bin: string): void {
  mkdirSync(bin, { recursive: true });
  const path = join(bin, 'git');
  writeFileSync(
    path,
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "git version 2.47.0"; exit 0; fi\nexec /bin/sleep 30\n',
  );
  chmodSync(path, 0o755);
}

const provider = (id: string, read: Provider['capture'], applies = true): Provider => ({
  id,
  description: id,
  appliesTo: () => applies,
  capture: read,
});

test('a capture whose signal aborts fails the provider it stopped and every one it had not reached, and keeps what finished', async () => {
  const home = mkdtempSync(join(tmpdir(), 'handspike-capture-'));
  try {
    hangingGit(join(home, 'bin'));
    let reached = false;
    const providers = [
      provider('before', async () => ({ status: 'absent', summary: 'not here' })),
      git,
      provider('after', async () => {
        reached = true;
        return { status: 'absent', summary: 'not here' };
      }),
      provider('elsewhere', async () => ({ status: 'absent', summary: 'not here' }), false),
    ];
    const stop = new AbortController();
    setTimeout(() => stop.abort(new Error('The capture passed its bound of 0.3 s.')), 300);
    const ctx = captureContext(realHost(home, join(home, 'bin')), node, stop.signal);
    expect(await capture(providers, ctx)).toEqual([
      { provider: 'before', status: 'absent', summary: 'not here' },
      {
        provider: 'git',
        status: 'failed',
        summary:
          'The capture was stopped before git finished: The capture passed its bound of 0.3 s.',
      },
      {
        provider: 'after',
        status: 'failed',
        summary:
          'The capture was stopped before it reached after: The capture passed its bound of 0.3 s.',
      },
      // A provider that does not apply is skipped, abort or not: deciding it runs no program.
      { provider: 'elsewhere', status: 'skipped', summary: 'does not apply to debian' },
    ]);
    expect(reached).toBe(false);
  } finally {
    rmSync(home, { force: true, recursive: true });
  }
}, 10_000);

test('a provider that throws once the signal aborts is failed as stopped, not with its own error', async () => {
  const home = mkdtempSync(join(tmpdir(), 'handspike-capture-'));
  try {
    const stop = new AbortController();
    const providers = [
      provider('parses', async () => {
        // As a provider that parses the empty output of a program the abort ended.
        stop.abort(new Error('The capture passed its bound of 300 s.'));
        throw new Error('JSON Parse error: Unexpected EOF');
      }),
    ];
    const ctx = captureContext(realHost(home, join(home, 'bin')), node, stop.signal);
    expect(await capture(providers, ctx)).toEqual([
      {
        provider: 'parses',
        status: 'failed',
        summary:
          'The capture was stopped before parses finished: The capture passed its bound of 300 s.',
      },
    ]);
  } finally {
    rmSync(home, { force: true, recursive: true });
  }
});
