import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { Host } from './host.ts';
import { convertQcow2 } from './qcow2.ts';

/** A file on the web, pinned by the SHA-256 of its content. */
export type PinnedFile = { url: string; sha256: string };

/** A distribution's own cloud image, for a release that no ready-made Tart image exists for. */
export type CloudImage = {
  /** A qcow2 disk. */
  disk: PinnedFile;
  /** The Debian package of Tart's guest agent, which `tart exec` talks to. */
  guestAgent: PinnedFile;
};

/** The files a cloud image starts from. Neither has run yet, and neither holds a secret. */
export type PreparedImage = { disk: string; seed: string };

/** Outside the checkout, like Tart's own image cache, so that every checkout shares it. */
export const DEFAULT_CACHE_DIR = join(homedir(), 'Library/Caches/handspike-test-rig');

export const CLOUD_DISK_GB = 20;

const AGENT_PACKAGE = 'tart-guest-agent.deb';

/**
 * What cloud-init does at the first boot. It creates no account, not even the distribution's own,
 * so nobody can log in until the rig's setup script adds one. The package's service names an
 * account that only Cirrus Labs images have, so the agent runs as root here.
 */
const USER_DATA = `#cloud-config
users: []
ssh_pwauth: true
write_files:
  - path: /etc/systemd/system/tart-guest-agent.service.d/10-handspike-rig.conf
    content: |
      [Service]
      User=root
runcmd:
  - [mkdir, -p, /run/handspike-rig]
  - [mount, -o, ro, /dev/disk/by-label/cidata, /run/handspike-rig]
  - [dpkg, --install, /run/handspike-rig/${AGENT_PACKAGE}]
  - [umount, /run/handspike-rig]
`;

/** `tart ip` finds a guest by its MAC address, which macOS records only for this identifier. */
const NETWORK_CONFIG = `network:
  version: 2
  ethernets:
    all:
      match:
        name: en*
      dhcp4: true
      dhcp-identifier: mac
`;

async function run(host: Host, argv: readonly string[]): Promise<void> {
  const result = await host.run(argv);
  if (result.code !== 0) {
    throw new Error(`${argv[0]} failed (exit ${result.code}): ${result.stderr.trim()}`);
  }
}

async function sha256(file: string): Promise<string> {
  const hash = new Bun.CryptoHasher('sha256');
  for await (const chunk of Bun.file(file).stream()) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

async function download(host: Host, file: PinnedFile, target: string): Promise<void> {
  await run(host, [
    'curl',
    '--fail',
    '--silent',
    '--show-error',
    '--location',
    '--output',
    target,
    file.url,
  ]);
  const actual = await sha256(target);
  if (actual !== file.sha256) {
    throw new Error(`${file.url} has the SHA-256 ${actual}, not the pinned ${file.sha256}`);
  }
}

/**
 * The raw disk and the cloud-init seed disc of a cloud image, made once and then kept in
 * `cacheDir` under a name that both pins and the cloud-init texts decide. A folder there is always complete, because the
 * files are made beside it and moved into place last.
 */
export async function prepareCloudImage(
  host: Host,
  image: CloudImage,
  cacheDir: string,
): Promise<PreparedImage> {
  const key = new Bun.CryptoHasher('sha256')
    .update([image.disk.sha256, image.guestAgent.sha256, USER_DATA, NETWORK_CONFIG].join('\n'))
    .digest('hex')
    .slice(0, 16);
  const ready = join(cacheDir, key);
  const prepared = { disk: join(ready, 'disk.img'), seed: join(ready, 'seed.iso') };
  if (existsSync(ready)) {
    return prepared;
  }

  mkdirSync(cacheDir, { mode: 0o700, recursive: true });
  const work = mkdtempSync(join(cacheDir, 'partial-'));
  try {
    const qcow2 = join(work, 'disk.qcow2');
    const seed = join(work, 'seed');
    const result = join(work, 'result');
    mkdirSync(seed);
    mkdirSync(result);
    await Promise.all([
      download(host, image.disk, qcow2),
      download(host, image.guestAgent, join(seed, AGENT_PACKAGE)),
    ]);
    writeFileSync(join(seed, 'user-data'), USER_DATA);
    writeFileSync(join(seed, 'network-config'), NETWORK_CONFIG);
    writeFileSync(join(seed, 'meta-data'), 'instance-id: handspike-rig\nlocal-hostname: ubuntu\n');
    await convertQcow2(qcow2, join(result, 'disk.img'), CLOUD_DISK_GB * 1e9);
    // cloud-init recognizes its seed by this volume name.
    await run(host, [
      'hdiutil',
      'makehybrid',
      '-quiet',
      '-iso',
      '-joliet',
      '-default-volume-name',
      'cidata',
      '-o',
      join(result, 'seed.iso'),
      seed,
    ]);
    try {
      renameSync(result, ready);
    } catch (error) {
      // Another checkout prepared the same image meanwhile.
      if (!existsSync(ready)) {
        throw error;
      }
    }
  } finally {
    rmSync(work, { force: true, recursive: true });
  }
  return prepared;
}
