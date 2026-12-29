import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, test } from 'vite-plus/test';

import { prepareCloudImage } from './cloud.ts';
import type { CloudImage } from './cloud.ts';
import { systemHost } from './host.ts';
import type { Host } from './host.ts';

/** An empty qcow2 disk: a header and an L1 table with no entry. */
function emptyDisk(): Buffer {
  const file = Buffer.alloc(104);
  file.write('QFI\u00FB', 'latin1');
  file.writeUInt32BE(3, 4);
  file.writeUInt32BE(16, 20);
  file.writeBigUInt64BE(65_536n, 24);
  file.writeUInt32BE(104, 100);
  return file;
}

const files = new Map<string, Buffer>([
  ['https://example.com/disk.img', emptyDisk()],
  ['https://example.com/agent.deb', Buffer.from('agent')],
]);

function pin(url: string) {
  const sha256 = new Bun.CryptoHasher('sha256').update(files.get(url)!).digest('hex');
  return { sha256, url };
}

const image: CloudImage = {
  disk: pin('https://example.com/disk.img'),
  guestAgent: pin('https://example.com/agent.deb'),
};

let cacheDir: string;
let commands: string[];
/** The seed's files, by name, as `hdiutil` was given them. */
let seeded: Map<string, string>;
let host: Host;

beforeEach(() => {
  cacheDir = join(makeScratchDirectory('test-rig-cloud'), 'cache');
  commands = [];
  seeded = new Map();
  host = {
    ...systemHost,
    run: async (argv) => {
      commands.push(argv[0]!);
      const output = argv[argv.indexOf(argv[0] === 'curl' ? '--output' : '-o') + 1]!;
      if (argv[0] === 'curl') {
        writeFileSync(output, files.get(argv.at(-1)!)!);
      } else {
        const folder = argv.at(-1)!;
        for (const name of readdirSync(folder)) {
          seeded.set(name, readFileSync(join(folder, name), 'utf8'));
        }
        writeFileSync(output, 'iso');
      }
      return { code: 0, stderr: '', stdout: '' };
    },
  };
});

test('prepares the disk and the seed once, and leaves nothing else in the cache', async () => {
  const first = await prepareCloudImage(host, image, cacheDir);

  expect(existsSync(first.disk)).toBe(true);
  expect(existsSync(first.seed)).toBe(true);
  expect(commands.toSorted()).toEqual(['curl', 'curl', 'hdiutil']);
  expect(readdirSync(cacheDir)).toHaveLength(1);

  expect(await prepareCloudImage(host, image, cacheDir)).toEqual(first);
  expect(commands).toHaveLength(3);
});

test('seeds the pinned guest agent, and no account', async () => {
  await prepareCloudImage(host, image, cacheDir);

  expect([...seeded.keys()].toSorted()).toEqual([
    'meta-data',
    'network-config',
    'tart-guest-agent.deb',
    'user-data',
  ]);
  expect(seeded.get('tart-guest-agent.deb')).toBe('agent');
  const userData = seeded.get('user-data');
  expect(userData).toMatch(/^#cloud-config\nusers: \[\]\n/);
  expect(userData).not.toMatch(/passw(?:or)?d:/);
});

test.each(['disk', 'guestAgent'] as const)(
  'refuses a %s whose content is not the pinned one, and caches nothing',
  async (part) => {
    const changed = { ...image, [part]: { ...image[part], sha256: '0'.repeat(64) } };

    await expect(prepareCloudImage(host, changed, cacheDir)).rejects.toThrow(/not the pinned 0+/);
    expect(readdirSync(cacheDir)).toEqual([]);
  },
);

test('a new pin prepares another image', async () => {
  const first = await prepareCloudImage(host, image, cacheDir);
  files.set('https://example.com/agent-2.deb', Buffer.from('agent 2'));
  const second = await prepareCloudImage(
    host,
    { ...image, guestAgent: pin('https://example.com/agent-2.deb') },
    cacheDir,
  );
  expect(second.seed).not.toBe(first.seed);
});
