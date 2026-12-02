import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { processHandle } from '@loomcli/core';
import { describe, expect, test } from 'vite-plus/test';

import type { BuildTarget } from './connection.js';
import { buildTargetOf, parseTargetProbe, targetProbeScript } from './target.js';
import type { TargetProbe } from './target.js';

const answers: [TargetProbe, BuildTarget | undefined][] = [
  [{ arch: 'arm64', avx2: false, musl: false, os: 'Darwin' }, 'darwin-arm64'],
  [{ arch: 'x86_64', avx2: true, musl: false, os: 'Darwin' }, 'darwin-x64'],
  [{ arch: 'x86_64', avx2: false, musl: false, os: 'Darwin' }, undefined],
  [{ arch: 'aarch64', avx2: false, musl: false, os: 'Linux' }, 'linux-arm64'],
  [{ arch: 'arm64', avx2: false, musl: false, os: 'Linux' }, 'linux-arm64'],
  [{ arch: 'aarch64', avx2: false, musl: true, os: 'Linux' }, 'linux-arm64-musl'],
  [{ arch: 'x86_64', avx2: true, musl: false, os: 'Linux' }, 'linux-x64'],
  [{ arch: 'amd64', avx2: true, musl: false, os: 'Linux' }, 'linux-x64'],
  [{ arch: 'x86_64', avx2: false, musl: false, os: 'Linux' }, 'linux-x64-baseline'],
  [{ arch: 'x86_64', avx2: true, musl: true, os: 'Linux' }, 'linux-x64-musl'],
  [{ arch: 'x86_64', avx2: false, musl: true, os: 'Linux' }, undefined],
  [{ arch: 'armv7l', avx2: false, musl: false, os: 'Linux' }, undefined],
  [{ arch: 'riscv64', avx2: false, musl: false, os: 'Linux' }, undefined],
  [{ arch: 'amd64', avx2: true, musl: false, os: 'FreeBSD' }, undefined],
];

describe('a probe answer maps to its build target, or to none', () => {
  test.each(answers)('%o', (probe, target) => {
    expect(buildTargetOf(probe)).toBe(target);
  });
});

test('the probe output parses into its four answers', () => {
  expect(parseTargetProbe('Linux\nx86_64\nmusl\nnone\n')).toEqual({
    arch: 'x86_64',
    avx2: false,
    musl: true,
    os: 'Linux',
  });
});

test('output that is not the four lines parses to nothing', () => {
  expect(parseTargetProbe('')).toBeUndefined();
  expect(parseTargetProbe('Linux\nx86_64\nglibc\navx2\n')).toBeUndefined();
  expect(parseTargetProbe('Linux\nx86_64\nother\n')).toBeUndefined();
});

test('the probe runs on this machine and reads a target it builds', async () => {
  const answer = await processHandle().spawn('/bin/sh', ['-c', targetProbeScript], {
    cwd: '/',
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
  }).exited;
  expect(answer.kind).toBe('exited');
  const probe = answer.kind === 'exited' ? parseTargetProbe(answer.stdout.text) : undefined;
  expect(probe).toBeDefined();
  expect(probe && buildTargetOf(probe)).toBeDefined();
});

describe('the C library line of the probe', () => {
  const libcLine = targetProbeScript.split('\n')[2] ?? '';

  async function libcWith(lddSays: string): Promise<string> {
    const bin = makeScratchDirectory('target-ldd');
    writeFileSync(join(bin, 'ldd'), `#!/bin/sh\nprintf '%s\\n' '${lddSays}' >&2\nexit 1\n`, {
      mode: 0o755,
    });
    const answer = await processHandle().spawn('/bin/sh', ['-c', libcLine], {
      cwd: '/',
      env: { PATH: `${bin}:/usr/bin:/bin` },
    }).exited;
    return answer.kind === 'exited' ? answer.stdout.text.trim() : '';
  }

  test('is musl when ldd names musl', async () => {
    expect(await libcWith('musl libc (x86_64)')).toBe('musl');
  });

  test('is glibc when ldd names glibc, whatever loaders are installed', async () => {
    expect(await libcWith('ldd (Debian GLIBC 2.41-12) 2.41')).toBe('other');
  });
});
