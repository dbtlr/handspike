import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { processHandle } from '@loomcli/core';
import type { Host as LoomHost } from '@loomcli/core';
import { expect, test } from 'vite-plus/test';

import type { Host } from '../fleet/schema.js';
import { capture, captureContext } from './run.js';
import type { CaptureSource } from './types.js';

const node: Host = {
  access: 'admin',
  lifecycle: 'long-lived',
  name: 'node-a',
  os: 'debian',
  roles: [],
  tags: [],
  grants: [],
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

/** A program that hangs. */
function hangingTool(bin: string): void {
  mkdirSync(bin, { recursive: true });
  const path = join(bin, 'tool');
  writeFileSync(path, '#!/bin/sh\nexec /bin/sleep 30\n');
  chmodSync(path, 0o755);
}

const provider = (id: string, read: CaptureSource['capture'], applies = true): CaptureSource => ({
  id,
  description: id,
  appliesTo: () => applies,
  capture: read,
});

test('a capture whose signal aborts fails the provider it stopped and every one it had not reached, and keeps what finished', async () => {
  const home = makeScratchDirectory('capture');
  hangingTool(join(home, 'bin'));
  let reached = false;
  const sources = [
    provider('before', async () => ({ status: 'absent', summary: 'not here' })),
    provider('hangs', async (ctx) => {
      await ctx.run('tool', ['read']);
      return { status: 'absent', summary: 'not here' };
    }),
    provider('after', async () => {
      reached = true;
      return { status: 'absent', summary: 'not here' };
    }),
    provider('elsewhere', async () => ({ status: 'absent', summary: 'not here' }), false),
  ];
  const stop = new AbortController();
  setTimeout(() => stop.abort(new Error('The capture passed its bound of 0.3 s.')), 300);
  const ctx = captureContext(realHost(home, join(home, 'bin')), node, stop.signal);
  expect(await capture(sources, ctx)).toEqual([
    { provider: 'before', status: 'absent', summary: 'not here' },
    {
      provider: 'hangs',
      status: 'failed',
      summary:
        'The capture was stopped before hangs finished: The capture passed its bound of 0.3 s.',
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
}, 10_000);

test('a provider that throws once the signal aborts is failed as stopped, not with its own error', async () => {
  const home = makeScratchDirectory('capture');
  const stop = new AbortController();
  const sources = [
    provider('parses', async () => {
      // As a provider that parses the empty output of a program the abort ended.
      stop.abort(new Error('The capture passed its bound of 300 s.'));
      throw new Error('JSON Parse error: Unexpected EOF');
    }),
  ];
  const ctx = captureContext(realHost(home, join(home, 'bin')), node, stop.signal);
  expect(await capture(sources, ctx)).toEqual([
    {
      provider: 'parses',
      status: 'failed',
      summary:
        'The capture was stopped before parses finished: The capture passed its bound of 300 s.',
    },
  ]);
});
