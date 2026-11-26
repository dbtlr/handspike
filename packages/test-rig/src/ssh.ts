import type { Host } from './host.ts';
import type { Machine } from './state.ts';

/** The environment that makes OpenSSH read the password from the machine's askpass script. */
export function askpassEnv(machine: Machine): Record<string, string> {
  return { SSH_ASKPASS: machine.askpassFile, SSH_ASKPASS_REQUIRE: 'force' };
}

/**
 * Double-quote a value for OpenSSH's own option parser, which splits an unquoted value at spaces.
 * OpenSSH versions disagree on escapes inside the quotes, so the rig refuses a state directory
 * with a double quote or a backslash in its path instead of escaping them.
 */
function sshQuoted(value: string): string {
  return `"${value}"`;
}

/**
 * The `ssh` arguments for a password login that trusts only the rig's recorded host keys.
 * `-F none` keeps the operator's own SSH configuration, keys, and agent out of it, and
 * `GlobalKnownHostsFile=none` keeps the Mac's system-wide known hosts out of it.
 */
export function sshArgs(machine: Machine, knownHostsFile: string): string[] {
  return [
    'ssh',
    '-F',
    'none',
    '-o',
    `UserKnownHostsFile=${sshQuoted(knownHostsFile)}`,
    '-o',
    'GlobalKnownHostsFile=none',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'PubkeyAuthentication=no',
    '-o',
    'PreferredAuthentications=password',
    '-o',
    'NumberOfPasswordPrompts=1',
    '-o',
    'ConnectTimeout=5',
    '-p',
    String(machine.port),
    `${machine.user}@${machine.address}`,
  ];
}

/** A login succeeds and `sudo` accepts the password, which it reads from the session's input. */
export async function canLogInWithSudo(
  host: Host,
  machine: Machine,
  knownHostsFile: string,
  password: string,
  signal: AbortSignal,
): Promise<boolean> {
  const result = await host.run([...sshArgs(machine, knownHostsFile), "sudo -S -p '' true"], {
    env: askpassEnv(machine),
    signal,
    stdin: `${password}\n`,
    timeoutMs: 30_000,
  });
  return result.code === 0;
}
