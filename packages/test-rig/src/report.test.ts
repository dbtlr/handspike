import { expect, test } from 'vite-plus/test';

import { systemHost } from './host.ts';
import { formatRig } from './report.ts';
import type { Rig } from './state.ts';

test('formatRig prints paths relative to the working directory and the same ssh command the rig logs in with', () => {
  const text = formatRig(
    {
      knownHostsFile: '/repo/.scratch/test-rig/known_hosts',
      machines: [
        {
          address: '192.0.2.10',
          askpassFile: '/repo/.scratch/test-rig/handspike-rig-linux-1a2b3c4d.askpass',
          hostKeys: ['ssh-ed25519 AAAA1', 'ssh-rsa AAAA2'],
          kind: 'linux',
          name: 'handspike-rig-linux-1a2b3c4d',
          passwordFile: '/repo/.scratch/test-rig/handspike-rig-linux-1a2b3c4d.password',
          port: 22,
          user: 'user',
        },
      ],
      stateDir: '/repo/.scratch/test-rig',
    },
    '/repo',
  );
  expect(text).toBe(
    [
      'handspike-rig-linux-1a2b3c4d (linux)',
      '  address   192.0.2.10:22',
      '  user      user',
      '  password  .scratch/test-rig/handspike-rig-linux-1a2b3c4d.password',
      '  host keys ssh-ed25519 AAAA1',
      '            ssh-rsa AAAA2',
      `  ssh       SSH_ASKPASS=.scratch/test-rig/handspike-rig-linux-1a2b3c4d.askpass SSH_ASKPASS_REQUIRE=force ssh -F none -o 'UserKnownHostsFile=".scratch/test-rig/known_hosts"' -o GlobalKnownHostsFile=none -o StrictHostKeyChecking=yes -o PubkeyAuthentication=no -o PreferredAuthentications=password -o NumberOfPasswordPrompts=1 -o ConnectTimeout=5 -p 22 user@192.0.2.10`,
      '',
    ].join('\n'),
  );
});

test('the printed ssh command runs in a shell when the state path has spaces and a quote', async () => {
  const stateDir = "/work/Rig Files/it's";
  const rig: Rig = {
    knownHostsFile: `${stateDir}/known_hosts`,
    machines: [
      {
        address: '192.0.2.10',
        askpassFile: `${stateDir}/handspike-rig-linux-1a2b3c4d.askpass`,
        hostKeys: ['ssh-ed25519 AAAA1'],
        kind: 'linux',
        name: 'handspike-rig-linux-1a2b3c4d',
        passwordFile: `${stateDir}/handspike-rig-linux-1a2b3c4d.password`,
        port: 22,
        user: 'user',
      },
    ],
    stateDir,
  };
  const line = formatRig(rig, '/elsewhere')
    .split('\n')
    .find((each) => each.startsWith('  ssh '));
  // Swap `ssh` for a script that shows the environment it got, then runs `ssh -G`, which prints
  // the configuration it would use without connecting.
  const probe = `sh -c 'printf "%s\\n" "SSH_ASKPASS=$SSH_ASKPASS"; exec ssh -G "$@"' sh `;
  const command = line?.replace(/^ {2}ssh {7}/u, '').replace(' ssh ', ` ${probe}`) ?? '';
  const result = await systemHost.run(['sh', '-c', command]);

  expect(result.code).toBe(0);
  expect(result.stdout).toContain(`SSH_ASKPASS=${stateDir}/handspike-rig-linux-1a2b3c4d.askpass\n`);
  expect(result.stdout).toContain(`userknownhostsfile ${stateDir}/known_hosts\n`);
});
