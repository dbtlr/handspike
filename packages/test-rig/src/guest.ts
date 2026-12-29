import { IMAGE_USER, RIG_USER } from './machines.ts';
import type { MachineKind } from './machines.ts';

// Each script runs as root inside a fresh test machine, through `tart exec -i <vm> sudo sh -c`.
// It reads the bootstrap credential from its standard input, so the password never appears in a
// command line on the Mac. It creates the rig's administrator, refuses SSH logins to the
// account that Cirrus Labs images ship with, and replaces the host keys that every clone of the image shares.

const LINUX_SETUP = `set -eu
IFS= read -r password
id ${RIG_USER} >/dev/null 2>&1 || useradd --create-home --shell /bin/bash --groups sudo ${RIG_USER}
printf '%s:%s\\n' ${RIG_USER} "$password" | chpasswd
printf 'DenyUsers ${IMAGE_USER}\\n' > /etc/ssh/sshd_config.d/10-handspike-rig.conf
rm -f /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub
ssh-keygen -A >/dev/null
systemctl restart ssh
`;

// sysadminctl takes the password as an argument, so it is visible to processes inside the guest
// for a moment; the guest is a throwaway machine with no other users.
const MACOS_SETUP = `set -eu
IFS= read -r password
id ${RIG_USER} >/dev/null 2>&1 || sysadminctl -addUser ${RIG_USER} -fullName User -password "$password" -admin 2>/dev/null
id ${RIG_USER} >/dev/null
printf 'DenyUsers ${IMAGE_USER}\\n' > /etc/ssh/sshd_config.d/100-handspike-rig.conf
rm -f /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub
ssh-keygen -A >/dev/null
`;

export function setupScript(kind: MachineKind): string {
  return kind === 'macos' ? MACOS_SETUP : LINUX_SETUP;
}

/** Prints every SSH host public key, one per line. */
export const HOST_KEYS_COMMAND = ['sh', '-c', 'cat /etc/ssh/ssh_host_*_key.pub'] as const;

/**
 * Turn host public key files into `<type> <base64>` entries, dropping comments and blank lines.
 * DSA keys are dropped too: OpenSSH no longer offers them, and macOS's sshd wrapper still writes
 * one at the first connection, which would make the same machine look like a new one.
 */
export function parseHostKeys(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter((fields) => fields.length >= 2 && fields[0] !== '' && !fields[0]?.startsWith('#'))
    .filter((fields) => fields[0] !== 'ssh-dss')
    .map((fields) => `${fields[0]} ${fields[1]}`);
}
