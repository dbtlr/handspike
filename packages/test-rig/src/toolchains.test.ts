import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import {
  codexInstallScript,
  codexRelease,
  rustupInstallScript,
  rustupRelease,
  uvInstallScript,
  uvRelease,
} from './toolchains.ts';

test('each test machine gets the official arm64 release of the pinned uv, rustup and Codex', () => {
  expect(uvRelease('linux').url).toBe(
    'https://github.com/astral-sh/uv/releases/download/0.14.0/uv-aarch64-unknown-linux-gnu.tar.gz',
  );
  expect(uvRelease('macos').url).toBe(
    'https://github.com/astral-sh/uv/releases/download/0.14.0/uv-aarch64-apple-darwin.tar.gz',
  );
  expect(rustupRelease('linux').url).toBe(
    'https://static.rust-lang.org/rustup/archive/1.29.4/aarch64-unknown-linux-gnu/rustup-init',
  );
  expect(rustupRelease('macos').url).toBe(
    'https://static.rust-lang.org/rustup/archive/1.29.4/aarch64-apple-darwin/rustup-init',
  );
  expect(codexRelease('linux').url).toBe(
    'https://github.com/openai/codex/releases/download/rust-v0.180.0/codex-aarch64-unknown-linux-musl.tar.gz',
  );
  expect(codexRelease('macos').url).toBe(
    'https://github.com/openai/codex/releases/download/rust-v0.180.0/codex-aarch64-apple-darwin.tar.gz',
  );
});

// A curl that writes `name` with other content than the pinned one.
function foreignCurl(folder: string, name: string) {
  const bin = join(folder, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'curl'), `#!/bin/sh\nprintf other > ${name}\n`);
  chmodSync(join(bin, 'curl'), 0o755);
  return bin;
}

test('a uv archive whose digest differs is removed and nothing is unpacked', () => {
  const folder = makeScratchDirectory('uv-install');
  const bin = foreignCurl(folder, 'uv.tar.gz');
  const ran = Bun.spawnSync(['/bin/bash', '-c', uvInstallScript('macos')], {
    cwd: folder,
    env: { HOME: join(folder, 'home'), PATH: `${bin}:/usr/bin:/bin` },
  });
  expect(ran.exitCode).toBe(1);
  expect(ran.stderr.toString()).toContain('uv archive digest differs');
  expect(existsSync(join(folder, 'uv.tar.gz'))).toBe(false);
  expect(existsSync(join(folder, 'home'))).toBe(false);
});

test('a rustup installer whose digest differs is removed and never runs', () => {
  const folder = makeScratchDirectory('rustup-install');
  const bin = foreignCurl(folder, 'rustup-init');
  const ran = Bun.spawnSync(['/bin/bash', '-c', rustupInstallScript('macos')], {
    cwd: folder,
    env: { HOME: join(folder, 'home'), PATH: `${bin}:/usr/bin:/bin` },
  });
  expect(ran.exitCode).toBe(1);
  expect(ran.stderr.toString()).toContain('rustup installer digest differs');
  expect(existsSync(join(folder, 'rustup-init'))).toBe(false);
  expect(existsSync(join(folder, 'home'))).toBe(false);
});

test('a Codex archive whose digest differs is removed and nothing is unpacked', () => {
  const folder = makeScratchDirectory('codex-install');
  const bin = foreignCurl(folder, 'codex.tar.gz');
  const ran = Bun.spawnSync(['/bin/bash', '-c', codexInstallScript('macos')], {
    cwd: folder,
    env: { HOME: join(folder, 'home'), PATH: `${bin}:/usr/bin:/bin` },
  });
  expect(ran.exitCode).toBe(1);
  expect(ran.stderr.toString()).toContain('Codex archive digest differs');
  expect(existsSync(join(folder, 'codex.tar.gz'))).toBe(false);
  expect(existsSync(join(folder, 'home'))).toBe(false);
});
