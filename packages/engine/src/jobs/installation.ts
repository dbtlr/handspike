import { randomUUID } from 'node:crypto';

import { sha256 } from '../capture/files.js';
import type { Executor } from '../executor/executor.js';
import { trustedFolder } from '../formulas/adoption/shared.js';
import type { SystemName } from '../formulas/adoption/shared.js';
import { change } from './scheduler.js';

// The elevated program takes content over stdin. Never copy a file from the
// managed home into a privileged schedule. Publish only at an empty name.
const publish = String.raw`
use strict;
use Fcntl qw(:DEFAULT);
my ($path,$name,$bytes,$account) = @ARGV;
local $/;
my $content = <STDIN> // '';
length($content) == $bytes or die;
my $created;
END { unlink $name if $created }
sysopen my $file,$name,O_WRONLY|O_CREAT|O_EXCL,0600 or die;
$created=1;
print $file $content or die;
close $file or die;
chmod 0644,$name or die;
if(length $account) {
  my $uid=getpwnam($account);
  defined $uid or die;
  chown $uid,-1,$name or die;
}
link $name,$path or die;
`;

const withdraw = String.raw`
use strict;
use Fcntl qw(:DEFAULT);
my ($path,$bytes)=@ARGV;
sysopen my $file,$path,O_RDONLY|O_NOFOLLOW|O_NONBLOCK or die;
-f $file or die;
local $/;
my $expected=<STDIN> // '';
length($expected)==$bytes && (<$file> // '') eq $expected or die;
unlink $path or die;
`;

/** Only the selected account may write events. All accounts can read structured evidence. */
export function installationFiles(executor: Executor, system: boolean) {
  return {
    async create(
      path: string,
      content: string,
      options: { account?: string; definition?: boolean } = {},
    ) {
      if (system) {
        await change(
          executor,
          true,
          '/usr/bin/perl',
          [
            '-e',
            publish,
            '--',
            path,
            `${path}.${randomUUID()}`,
            String(Buffer.byteLength(content)),
            options.account ?? '',
          ],
          { input: content },
        );
      } else {
        await executor.guardedChange(path, null, {
          content,
          mode: options.definition ? 0o644 : 0o600,
        });
      }
    },
    async remove(path: string, expected: string) {
      if (system) {
        await change(
          executor,
          true,
          '/usr/bin/perl',
          ['-e', withdraw, '--', path, String(Buffer.byteLength(expected))],
          { input: expected },
        );
      } else {
        const info = await executor.stat(path);
        if (info) {
          await executor.guardedChange(path, { sha256: sha256(expected), mode: info.mode }, null);
        }
      }
    },
  };
}

export async function systemFolders(
  executor: Executor,
  os: SystemName,
  root: string,
  directory: string,
  create: boolean,
) {
  const units = os === 'linux' ? '/etc/systemd/system' : '/Library/LaunchDaemons';
  for (const folder of [units, root, directory]) {
    if (create && folder !== units && !(await executor.stat(folder))) {
      await change(executor, true, '/bin/mkdir', ['-m', '0755', folder]);
    }
    if (await trustedFolder(executor, os, folder)) {
      throw new Error('the system schedule needs a protected folder owned by root');
    }
  }
}
