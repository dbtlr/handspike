import { isAbsolute } from 'node:path';

import type { SshLogin, SshMachine } from './connection.js';
import { SshSettingError } from './errors.js';

// The arguments of every `ssh` the Hub runs (ADR-0045). `-F none` and the options below leave out
// every SSH configuration file, agent, and known-hosts file the Hub did not write, and offer only
// the login's one credential. Each `ssh` runs in the connection's folder, so the control socket is
// named relative to it: an absolute path there can pass the 104 bytes macOS allows a socket's path.

/** The control socket's name in the connection's folder. */
export const controlSocket = 'control';

/** The askpass program's name in the connection's folder. */
export const askpassProgram = 'askpass';

/** The pipe the askpass program reads the password from, in the connection's folder. */
export const passwordPipe = 'password';

/** The known-hosts file of a first contact, holding only the declared keys, in the folder. */
export const firstContactKnownHosts = 'first-contact_known_hosts';

/**
 * Double-quotes a path for OpenSSH's own option parser, which splits an unquoted value at spaces,
 * and doubles `%`, which it expands. OpenSSH versions disagree on escapes inside the quotes, so a
 * path with a double quote, a backslash, or a control character is refused, as is a relative one.
 */
export function sshPathValue(path: string): string {
  // oxlint-disable-next-line no-control-regex -- the control characters are what it refuses.
  if (!isAbsolute(path) || /["\\\u0000-\u001F\u007F]/u.test(path)) {
    throw new SshSettingError(
      `The path ${path} cannot be given to ssh: it must be absolute, with no double quote, backslash, or control character.`,
    );
  }
  return `"${path.replaceAll('%', '%%')}"`;
}

/** Throws `SshSettingError` unless the name is an account name `ssh` and `sudo` take as written. */
export function checkAccountName(account: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_.-]*\$?$/u.test(account)) {
    throw new SshSettingError(
      `The account name ${account} is not one the Hub logs in or acts as: it must start with a letter or an underscore and hold only letters, digits, underscores, dots, and hyphens.`,
    );
  }
}

/** Throws `SshSettingError` unless the identity is a DNS name or an IP address `ssh` takes. */
export function checkIdentity(identity: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9.:-]*$/u.test(identity)) {
    throw new SshSettingError(
      `The machine's identity ${identity} is not a DNS name or an IP address.`,
    );
  }
}

function option(name: string, value: string): string[] {
  return ['-o', `${name}=${value}`];
}

/** What every `ssh` of the connection is given: no file, agent, or forwarding the Hub did not set. */
function common(machine: SshMachine, knownHostsFile: string, account: string): string[] {
  return [
    '-F',
    'none',
    ...option('UserKnownHostsFile', sshPathValue(knownHostsFile)),
    ...option('GlobalKnownHostsFile', 'none'),
    ...option('StrictHostKeyChecking', 'yes'),
    ...option('UpdateHostKeys', 'no'),
    ...option('CheckHostIP', 'no'),
    ...option('HashKnownHosts', 'no'),
    ...option('IdentityAgent', 'none'),
    ...option('ForwardAgent', 'no'),
    ...option('ForwardX11', 'no'),
    ...option('ClearAllForwardings', 'yes'),
    ...option('PermitLocalCommand', 'no'),
    ...option('GSSAPIAuthentication', 'no'),
    ...option('HostbasedAuthentication', 'no'),
    ...option('ControlPath', controlSocket),
    ...option('ControlPersist', 'no'),
    ...option('ConnectTimeout', '15'),
    ...option('ServerAliveInterval', '15'),
    ...option('ServerAliveCountMax', '4'),
    ...option('EscapeChar', 'none'),
    '-p',
    String(machine.port),
    '-l',
    account,
  ];
}

/** The options that offer the login's one credential and nothing else. */
function credential(login: SshLogin): string[] {
  if ('password' in login) {
    return [
      ...option('BatchMode', 'no'),
      ...option('PubkeyAuthentication', 'no'),
      ...option('IdentitiesOnly', 'yes'),
      ...option('PasswordAuthentication', 'yes'),
      ...option('KbdInteractiveAuthentication', 'yes'),
      ...option('PreferredAuthentications', 'keyboard-interactive,password'),
      ...option('NumberOfPasswordPrompts', '1'),
    ];
  }
  return [
    ...option('BatchMode', 'yes'),
    ...option('PubkeyAuthentication', 'yes'),
    ...option('IdentitiesOnly', 'yes'),
    ...option('IdentityFile', sshPathValue(login.keyFile)),
    ...option('PasswordAuthentication', 'no'),
    ...option('KbdInteractiveAuthentication', 'no'),
    ...option('PreferredAuthentications', 'publickey'),
  ];
}

/**
 * The master connection: it logs in with the credential, opens the control socket, and runs no
 * command. It never joins an existing master.
 */
export function masterArguments(
  machine: SshMachine,
  login: SshLogin,
  knownHostsFile: string,
): string[] {
  return [
    ...common(machine, knownHostsFile, login.account),
    ...credential(login),
    ...option('ControlMaster', 'yes'),
    '-N',
    '-T',
    '--',
    machine.identity,
  ];
}

/**
 * One session over the master: no terminal, and no authentication of its own, so it runs over the
 * master or not at all, never through a new login.
 */
export function sessionArguments(
  machine: SshMachine,
  login: SshLogin,
  knownHostsFile: string,
  command: string,
): string[] {
  return [
    ...common(machine, knownHostsFile, login.account),
    ...option('BatchMode', 'yes'),
    ...option('PreferredAuthentications', 'none'),
    ...option('ControlMaster', 'no'),
    '-T',
    '--',
    machine.identity,
    command,
  ];
}

/** A request to the master through its control socket: `check` or `exit`. */
export function controlArguments(
  machine: SshMachine,
  login: SshLogin,
  knownHostsFile: string,
  request: 'check' | 'exit',
): string[] {
  return [
    ...common(machine, knownHostsFile, login.account),
    ...option('BatchMode', 'yes'),
    '-O',
    request,
    '--',
    machine.identity,
  ];
}
