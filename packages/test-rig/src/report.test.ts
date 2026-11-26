import { expect, test } from 'vite-plus/test';

import { formatRig } from './report.ts';

test('formatRig prints paths relative to the working directory and the same ssh command the rig logs in with', () => {
  const text = formatRig(
    {
      knownHostsFile: '/repo/.scratch/test-rig/known_hosts',
      machines: [
        {
          address: '192.0.2.10',
          askpassFile: '/repo/.scratch/test-rig/handspike-rig-linux.askpass',
          hostKeys: ['ssh-ed25519 AAAA1', 'ssh-rsa AAAA2'],
          kind: 'linux',
          name: 'handspike-rig-linux',
          passwordFile: '/repo/.scratch/test-rig/handspike-rig-linux.password',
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
      'handspike-rig-linux (linux)',
      '  address   192.0.2.10:22',
      '  user      user',
      '  password  .scratch/test-rig/handspike-rig-linux.password',
      '  host keys ssh-ed25519 AAAA1',
      '            ssh-rsa AAAA2',
      `  ssh       SSH_ASKPASS=.scratch/test-rig/handspike-rig-linux.askpass SSH_ASKPASS_REQUIRE=force ssh -F none -o 'UserKnownHostsFile=".scratch/test-rig/known_hosts"' -o GlobalKnownHostsFile=none -o StrictHostKeyChecking=yes -o PubkeyAuthentication=no -o PreferredAuthentications=password -o NumberOfPasswordPrompts=1 -o ConnectTimeout=5 -p 22 user@192.0.2.10`,
      '',
    ].join('\n'),
  );
});
