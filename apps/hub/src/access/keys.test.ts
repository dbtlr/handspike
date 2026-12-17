import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { hubKey } from '../adoption/hub-key.js';
import { rigHost } from '../ssh/rig.js';
import { keyChanges } from './keys.js';

async function devices() {
  const home = makeScratchDirectory('access-keys');
  const host = rigHost(home);
  const make = async (name: string) =>
    (await hubKey(host, join(home, name))).publicKey.split(' ').slice(0, 2).join(' ');
  return {
    first: await make('first'),
    host,
    second: await make('second'),
    third: await make('third'),
  };
}

test('an omitted device keeps its access and a restricted key keeps its options, comment and line ending', async () => {
  const { host, first, second, third } = await devices();
  const before = `# local\ncommand="echo test",no-pty ${first} earlier\r\n${second} desk`;
  const keys = [
    { device: 'one', key: first },
    { device: 'three', key: third },
  ];
  const plan = await keyChanges(host, before, keys);
  expect(plan.add).toEqual([{ device: 'three', fingerprint: expect.stringMatching(/^SHA256:/u) }]);
  expect(plan.remove).toEqual([]);
  expect(plan.content).toBe(`${before}\n${third} three\n`);
  expect((await keyChanges(host, plan.content, [])).content).toBe(plan.content);
});

test('explicit revocation matches every copy of the key, independent of comments, and reports absence on repeat', async () => {
  const { host, first, second } = await devices();
  const revoke = [{ device: 'one', key: first, revoke: true }];
  const plan = await keyChanges(
    host,
    `${first} old\nrestrict ${first} local\n${second} one\n`,
    revoke,
  );
  expect(plan.content).toBe(`${second} one\n`);
  expect(plan.remove).toEqual([{ device: 'one', fingerprint: expect.any(String) }]);
  expect(plan.lastKey).toBe(false);
  expect((await keyChanges(host, plan.content, revoke)).remove).toEqual([]);
  expect((await keyChanges(host, `${first}\n`, revoke)).lastKey).toBe(true);
});

test('exact removes unlisted identities, preserves local comments and warns before replacing the last existing key', async () => {
  const { host, first, second } = await devices();
  const plan = await keyChanges(
    host,
    `# local\n\n${first}\n`,
    [{ device: 'two', key: second }],
    'exact',
  );
  expect(plan.remove).toEqual([{ device: null, fingerprint: expect.any(String) }]);
  expect(plan.lastKey).toBe(true);
  expect(plan.content).toBe(`# local\n\n${second} two\n`);
  expect((await keyChanges(host, plan.content, [], 'exact')).lastKey).toBe(true);
});

test('a duplicate identity, invalid key or ambiguous existing file stops the plan without quoting the file', async () => {
  const { host, first } = await devices();
  await expect(
    keyChanges(host, '', [
      { device: 'one', key: first },
      { device: 'two', key: first, revoke: true },
    ]),
  ).rejects.toThrow(/distinct/u);
  await expect(keyChanges(host, `${first}\ninvalid-line\n`, [], 'exact')).rejects.toThrow(
    /^Check each public key/u,
  );
  await expect(keyChanges(host, '', [{ device: 'test', key: 'ssh-ed25519 AAAA' }])).rejects.toThrow(
    /^Check each public key/u,
  );
  await expect(keyChanges(host, `cert-authority ${first}\n`, [], 'exact')).rejects.toThrow(
    /certificate/u,
  );
  const plan = await keyChanges(host, `from="example.com" ${first}\n`, []);
  expect(plan.content).toContain('from=');
});

test('a restricted or expired key alone cannot prove another usable key will remain', async () => {
  const { host, first, second } = await devices();
  const before = `${first}\nexpiry-time="20000101" ${second}\n`;
  const plan = await keyChanges(host, before, [{ device: 'one', key: first, revoke: true }]);
  expect(plan.lastKey).toBe(true);
  expect(plan.content).toBe(`expiry-time="20000101" ${second}\n`);
});

test('an addition cannot publish a file too large for verification', async () => {
  const { host, first } = await devices();
  const before = `#${'x'.repeat(1024 * 1024 - 2)}\n`;
  await expect(keyChanges(host, before, [{ device: 'one', key: first }])).rejects.toThrow(/1 MiB/u);
});
