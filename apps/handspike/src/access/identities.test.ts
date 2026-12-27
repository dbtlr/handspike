import { readFileSync } from 'node:fs';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { expect, test } from 'vite-plus/test';

import { findIdentities } from './identities.js';

/** The settings a login test would use, read back by the real ssh. */
async function settingsFor(printed: string[], hostKeyAlgorithm: string | null = null) {
  const folder = makeScratchDirectory('identities');
  const mock = mockProcess({
    programs: {
      hostname: () => ({ stdout: 'hub.local\n' }),
      id: () => ({ stdout: 'operator\n' }),
      ssh: () => ({ stdout: `${printed.join('\n')}\n` }),
      'ssh-add': () => ({ code: 1 }),
    },
  });
  const host: Parameters<typeof findIdentities>[0] = {
    env: {},
    home: mock.home,
    spawn: (command, args, options) => mock.spawn(command, args, { cwd: '/', env: {}, ...options }),
    uid: 501,
  };
  const { settings } = await findIdentities(host, folder, {
    accounts: ['dev'],
    address: 'node-b',
    hostKeyAlgorithm,
  });
  const path = settings.get('dev') ?? '';
  const read = Bun.spawnSync(['ssh', '-F', path, '-G', 'node-b']);
  const lines = read.stdout.toString().split('\n');
  return {
    file: readFileSync(path, 'utf8'),
    value: (name: string) =>
      lines.find((line) => line.startsWith(`${name} `))?.slice(name.length + 1),
  };
}

test('the operator settings survive without any identity of their own', async () => {
  const { file, value } = await settingsFor([
    'host node-b',
    'user dev',
    'hostname 192.0.2.10',
    'port 2222',
    'identityfile ~/.ssh/other',
    'certificatefile ~/.ssh/other-cert.pub',
    'identityagent /tmp/with space/agent.sock',
    'userknownhostsfile /tmp/with space/known /tmp/second',
    'settingofalaterversion yes',
  ]);
  expect(file).not.toContain('other');
  expect([value('hostname'), value('port')]).toEqual(['192.0.2.10', '2222']);
  expect(value('identityagent')).toBe('/tmp/with space/agent.sock');
  expect(value('userknownhostsfile')).toBe('/tmp/with space/known /tmp/second');
});

test.each([
  ['ssh-ed25519,ecdsa-sha2-nistp256,ssh-rsa', 'ecdsa-sha2-nistp256,ssh-ed25519,ssh-rsa'],
  ['ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp256'],
  ['ssh-ed25519', 'ecdsa-sha2-nistp256,ssh-ed25519'],
])('the trusted host key algorithm comes before the others of %s', async (list, expected) => {
  const { value } = await settingsFor([`hostkeyalgorithms ${list}`], 'ecdsa-sha2-nistp256');
  expect(value('hostkeyalgorithms')).toBe(expected);
});

test.each([
  ['jump.example', "ssh -o BatchMode=yes -W '[%h]:%p' 'ssh://jump.example'"],
  [
    'ops@first.example:2200,second',
    "ssh -o BatchMode=yes -J 'ops@first.example:2200' -W '[%h]:%p' 'ssh://second'",
  ],
])('a jump through %s keeps its own settings', async (jump, command) => {
  const { value } = await settingsFor(['hostname 192.0.2.10', `proxyjump ${jump}`]);
  expect(value('proxycommand')).toBe(command);
  expect(value('proxyjump')).toBeUndefined();
});
