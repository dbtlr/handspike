import { expect, test } from 'vite-plus/test';

import { systemHost } from './host.ts';
import { sshArgs } from './ssh.ts';
import type { Machine } from './state.ts';

const machine: Machine = {
  address: '192.0.2.10',
  askpassFile: '/state/handspike-rig-linux.askpass',
  hostKeys: ['ssh-ed25519 AAAA1'],
  kind: 'linux',
  name: 'handspike-rig-linux',
  passwordFile: '/state/handspike-rig-linux.password',
  port: 22,
  user: 'user',
};

// `ssh -G` prints the configuration OpenSSH would use, without connecting.
async function effectiveConfig(knownHostsFile: string): Promise<string> {
  const args = sshArgs(machine, knownHostsFile);
  const result = await systemHost.run([args[0] ?? 'ssh', '-G', ...args.slice(1)]);
  expect(result.code).toBe(0);
  return result.stdout;
}

test('the login trusts only the rig known_hosts file, even at a path with spaces', async () => {
  const config = await effectiveConfig('/example/My none folder/known_hosts');

  expect(config).toContain('userknownhostsfile /example/My none folder/known_hosts\n');
  expect(config).toContain('globalknownhostsfile none\n');
  expect(config).toContain('stricthostkeychecking true\n');
  expect(config).toContain('pubkeyauthentication false\n');
});

test('a quote or a backslash in the known_hosts path reaches OpenSSH unchanged', async () => {
  const config = await effectiveConfig(String.raw`/example/a "q" b\c/known_hosts`);

  expect(config).toContain('userknownhostsfile /example/a "q" b\\c/known_hosts\n');
});
