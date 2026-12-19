import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { t3InstallScript, t3PrepareReader, t3Release } from './t3-code.ts';

test('each test machine gets the official arm64 archive of the pinned release', () => {
  expect(t3Release('linux').url).toBe(
    'https://github.com/pingdotgg/t3code/releases/download/v0.1.16/t3-0.1.16-linux-arm64.tar.gz',
  );
  expect(t3Release('macos').url).toBe(
    'https://github.com/pingdotgg/t3code/releases/download/v0.1.16/t3-0.1.16-darwin-arm64.tar.gz',
  );
});

test('an archive whose digest differs is removed and nothing is unpacked', () => {
  const folder = makeScratchDirectory('t3-install');
  const bin = join(folder, 'bin');
  mkdirSync(bin);
  // A curl that writes an archive other than the pinned one where it was asked to.
  writeFileSync(join(bin, 'curl'), '#!/bin/sh\nprintf other > t3.tar.gz\n');
  chmodSync(join(bin, 'curl'), 0o755);
  const ran = Bun.spawnSync(['/bin/bash', '-c', t3InstallScript('macos')], {
    cwd: folder,
    env: { HOME: join(folder, 'home'), PATH: `${bin}:/usr/bin:/bin` },
  });
  expect(ran.exitCode).toBe(1);
  expect(ran.stderr.toString()).toContain('T3 Code archive digest differs');
  expect(existsSync(join(folder, 't3.tar.gz'))).toBe(false);
  expect(existsSync(join(folder, 'home'))).toBe(false);
});

test('the operator prepares one private read-only project client without printing its value', () => {
  const home = makeScratchDirectory('t3-reader');
  const bin = join(home, '.local/bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, 't3'),
    `#!/bin/sh
case "$*" in
  "auth session issue --scope orchestration:read --ttl 10m --token-only") echo example ;;
  *) exit 3 ;;
esac
`,
    { mode: 0o755 },
  );
  const prepared = Bun.spawnSync(['/bin/bash', '-c', t3PrepareReader(47613)], {
    cwd: home,
    env: { HOME: home, PATH: '/usr/bin:/bin' },
  });
  expect(prepared.exitCode).toBe(0);
  expect(prepared.stdout.toString() + prepared.stderr.toString()).toBe('');
  const config = join(home, '.config/t3/projects.curl');
  expect(statSync(config).mode & 0o777).toBe(0o600);
  expect(readFileSync(config, 'utf8')).toBe(
    'url = "http://127.0.0.1:47613/api/projects"\nheader = "Authorization: Bearer example"\n',
  );
});
