import { isIP } from 'node:net';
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
  // OpenSSH expands `${NAME}` in these paths even inside quotes, so the file it reads could differ
  // from the one the Hub checked.
  // oxlint-disable-next-line no-control-regex -- the control characters are what it refuses.
  if (!isAbsolute(path) || /["\\\u0000-\u001F\u007F]/u.test(path) || path.includes('${')) {
    throw new SshSettingError(
      `The path ${path} cannot be given to ssh: it must be absolute, with no double quote, backslash, control character, or \`\${\`.`,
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

/** An IPv4 address as OpenSSH writes it: four decimal numbers up to 255, with no leading zero. */
const dottedQuad =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/u;

/**
 * A DNS name with no dot at its end: labels of ASCII letters, digits, and inner hyphens. The
 * classes are spelled out with no case-insensitive flag, which under Unicode matching would also
 * take letters such as the Kelvin sign that lower-case into ASCII.
 */
const dnsName =
  /^(?=.{1,253}$)[A-Za-z\d](?:[A-Za-z\d-]{0,61}[A-Za-z\d])?(?:\.[A-Za-z\d](?:[A-Za-z\d-]{0,61}[A-Za-z\d])?)*$/u;

/** A last label that makes a name read as an IPv4 address: a decimal, octal, or hex number. */
const numberLabel = /^(?:\d+|0[xX][\dA-Fa-f]*)$/u;

/**
 * The dotted spelling of an IPv4 address written in another form `inet_aton` reads, such as
 * `127.1` or `0x7f.1`, or undefined when the text is not one. The URL standard's host parser reads
 * these forms as the C library does.
 */
function dottedSpelling(identity: string): string | undefined {
  const parts = identity.split('.');
  if (parts.length > 4 || !parts.every((part) => /^(?:0[xX][\dA-Fa-f]+|\d+)$/u.test(part))) {
    return undefined;
  }
  try {
    const { hostname } = new URL(`http://${identity}/`);
    return dottedQuad.test(hostname) ? hostname : undefined;
  } catch {
    return undefined;
  }
}

/** The hexadecimal words of an IPv6 address's text, read in its shortest spelling. */
function hexWords(text: string): number[] {
  return text === '' ? [] : text.split(':').map((word) => Number.parseInt(word, 16));
}

/** The eight 16-bit words of an IPv6 address in its shortest spelling, which `::` may shorten. */
function ipv6Words(shortest: string): number[] {
  const [head = '', tail] = shortest.split('::');
  const left = hexWords(head);
  const right = tail === undefined ? [] : hexWords(tail);
  return [...left, ...Array.from({ length: 8 - left.length - right.length }, () => 0), ...right];
}

/**
 * The IPv6 address's spelling as the C library's `getnameinfo` writes it, which OpenSSH uses: the
 * shortest lower-case spelling, with an IPv4-mapped address ending in its dotted IPv4 address.
 * Undefined when the text is not an IPv6 address, or is an IPv4-compatible one, which C libraries
 * spell in different ways.
 */
function ipv6Spelling(identity: string): string | undefined {
  let shortest: string;
  try {
    shortest = new URL(`http://[${identity}]/`).hostname.slice(1, -1);
  } catch {
    return undefined;
  }
  const words = ipv6Words(shortest);
  const [fifth = 0, high = 0, low = 0] = words.slice(5);
  const zeroTo = (end: number): boolean => words.slice(0, end).every((word) => word === 0);
  if (zeroTo(6) && high !== 0) {
    return undefined;
  }
  if (zeroTo(5) && fifth === 65_535) {
    return `::ffff:${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  return shortest;
}

/**
 * The machine's identity as OpenSSH spells it when it looks up the machine's host keys, so the Hub
 * connects, pins, and compares with that one spelling, and two spellings of one machine never hold
 * two pins. It takes only an identity that OpenSSH reads as the same destination, and never
 * rewrites one into another:
 *
 * - an IP address written as the Hub's own C library writes it, which OpenSSH rewrites every
 *   address into: an IPv4 address as four decimal numbers, an IPv6 address in its shortest
 *   lower-case spelling, with an IPv4-mapped address ending in its dotted IPv4 address;
 * - a DNS name with no dot at its end whose last label is not a number, so it never reads as an
 *   address. OpenSSH matches a name in any case, so it answers the name in lower case.
 *
 * Throws `SshSettingError` for anything else, naming the address's spelling where the identity is
 * an address written another way, such as `127.1` for `127.0.0.1`. It refuses an IPv6 address with
 * a zone, such as `fe80::1%lo0`, and an IPv4-compatible IPv6 address, such as `::7f00:1`, which C
 * libraries spell in different ways: the Hub does not reach a machine by either.
 */
export function canonicalIdentity(identity: string): string {
  if (dottedQuad.test(identity)) {
    return identity;
  }
  const spelling = isIP(identity) === 6 ? ipv6Spelling(identity) : dottedSpelling(identity);
  if (spelling === identity) {
    return identity;
  }
  if (spelling !== undefined) {
    throw new SshSettingError(
      `The machine's identity ${identity} is an address OpenSSH spells another way: write it as ${spelling}.`,
    );
  }
  const lastLabel = identity.split('.').at(-1) ?? '';
  if (isIP(identity) === 0 && dnsName.test(identity) && !numberLabel.test(lastLabel)) {
    return identity.toLowerCase();
  }
  throw new SshSettingError(
    `The machine's identity ${identity} is not a DNS name or an IP address the Hub connects to: a name has no dot at its end and a last label that is not a number, and an address is written as OpenSSH writes it.`,
  );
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

/** Asks the master, through its control socket, to exit. */
export function exitArguments(
  machine: SshMachine,
  login: SshLogin,
  knownHostsFile: string,
): string[] {
  return [
    ...common(machine, knownHostsFile, login.account),
    ...option('BatchMode', 'yes'),
    '-O',
    'exit',
    '--',
    machine.identity,
  ];
}
