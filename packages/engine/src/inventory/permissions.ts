import { z } from 'zod';

import { sha256 } from '../capture/files.js';
import { redactText } from '../capture/redact.js';
import type { Executor } from '../executor/executor.js';
import { executorPath } from '../executor/path.js';

// Only public, literal arguments can appear in the capture scope and sudo's own logs.
const literal = z
  .string()
  .refine(
    (value) => value.isWellFormed() && !/[\0\r\n]/u.test(value) && redactText(value) === value,
    'expected a single line of non-secret text',
  );
const sudoCommand = z.strictObject({
  command: literal.refine((value) => {
    try {
      return value !== '/' && executorPath(value) === value;
    } catch {
      return false;
    }
  }, 'expected an absolute command path'),
  args: z.array(literal),
});
export type SudoCommand = z.infer<typeof sudoCommand>;

export const passwordlessSudoSchema = z
  .array(sudoCommand)
  .min(1)
  .max(16)
  .refine(
    (calls) => Buffer.byteLength(JSON.stringify(calls)) <= 16384,
    'sudo checks exceed 16 KiB',
  );

// The lookup key preserves argument boundaries. Inventory never carries command text.
export function permissionKey({ command, args }: SudoCommand) {
  return sha256(JSON.stringify([command, ...args]));
}

export const permissionSchema = z.enum(['allowed', 'denied', 'password-required', 'unknown']);
export type Permission = z.infer<typeof permissionSchema>;

export function permissionIssue(index: number, answer: Exclude<Permission, 'allowed'> | undefined) {
  const observed = {
    denied: 'local policy denied the command',
    'password-required': 'the matching rule requires a password',
    unknown: 'the Agent could not verify the rule without a password',
    missing: 'there is no current inventory answer',
  }[answer ?? 'missing'];
  return `Expected passwordless sudo for declaration #${String(index + 1)}, but ${observed}. Check the managed account’s sudo policy and the exact command and arguments in scripts.yaml, then refresh inventory and plan again.`;
}

// Without a terminal sudo wraps a listing at 80 columns, unless COLUMNS names a width.
const listingOptions = { env: { COLUMNS: '1000000', LC_ALL: 'C' }, timeoutMs: 2000 };

// Listing may succeed because a different command is passwordless. Only the
// authentication option on sudo's own matching rule establishes this answer.
export async function checkPermission(executor: Executor, call: SudoCommand): Promise<Permission> {
  const args = [call.command, ...call.args];
  try {
    const result = await executor.run(
      '/usr/bin/sudo',
      ['-k', '-n', '-ll', '-u', 'root', '--', ...args],
      listingOptions,
    );
    if (!result || result.stderr) {
      return 'unknown';
    }
    const refused = result.code === 1 && !result.stdout;
    if (refused) {
      // sudo 1.9.13 through p2 (including macOS) checks the path twice
      // in list mode with arguments. Its exit 1 cannot establish denial.
      const version = await executor.run('/usr/bin/sudo', ['-V'], listingOptions);
      if (!version || version.code !== 0 || !/^Sudo version [0-9]/u.test(version.stdout)) {
        return 'unknown';
      }
      if (!/^Sudo version 1\.9\.13(?:p[12])?\s/u.test(version.stdout)) {
        return 'denied';
      }
    }
    if (refused || (result.code === 0 && result.stdout === `${args.join(' ')}\n`)) {
      // Older sudo on macOS prints only the command. Get its rule separately.
      const listing = await executor.run('/usr/bin/sudo', ['-k', '-n', '-ll'], listingOptions);
      if (listing?.code !== 0 || listing.stderr) {
        return 'unknown';
      }
      return fullPermission(listing.stdout) === 'allowed'
        ? 'allowed'
        : listedPermission(listing.stdout, call, refused);
    }
    if (result.code !== 0) {
      return 'unknown';
    }
    const lines = result.stdout.split('\n');
    const commands = lines.indexOf('    Commands:');
    if (
      !lines[0]?.startsWith('Sudoers entry:') ||
      !lines[1]?.startsWith('    RunAsUsers: ') ||
      commands < 2 ||
      !lines[commands + 1]?.startsWith('\t') ||
      !lines.slice(commands + 1, -2).every((line) => line.startsWith('\t')) ||
      lines.at(-2) !== `    Matched: ${args.join(' ')}` ||
      lines.at(-1) !== ''
    ) {
      return 'unknown';
    }
    return authentication(lines.slice(0, commands));
  } catch {
    return 'unknown';
  }
}

/**
 * Whether sudo's rules let the account run every command as root without a password. Reads sudo's
 * own listing, without a prompt, and runs no other command. Only `allowed` establishes it.
 */
export async function checkFullPasswordlessSudo(executor: Executor): Promise<Permission> {
  try {
    const listing = await executor.run('/usr/bin/sudo', ['-k', '-n', '-ll'], listingOptions);
    return listing?.code === 0 && !listing.stderr ? fullPermission(listing.stdout) : 'unknown';
  } catch {
    return 'unknown';
  }
}

// What an entry with no tag of its own needs. sudo asks for a password unless the Defaults it lists
// above the entries carry `!authenticate`, where the last one decides. Settings bound to the
// invoking account are in that list. Settings bound to a command or a run-as account come under
// their own heading. One that names the option there, or anywhere else this does not read, leaves
// the answer unknown.
function untaggedPermission(preamble: string): Permission {
  const option = /\bauthenticate\b/u;
  if (!option.test(preamble)) {
    return 'password-required';
  }
  const found = /^Matching Defaults entries for [^\n]*:\n {4}([^\n]*)([^]*)$/u.exec(preamble);
  // sudo quotes a value that holds a space, so the text of a quoted value is never a setting.
  const settings = found?.[1]?.replace(/"(?:\\.|[^"\\])*"/gu, '');
  if (settings === undefined || settings.includes('"') || option.test(found?.[2] ?? '')) {
    return 'unknown';
  }
  const named = settings.split(', ').filter((setting) => option.test(setting));
  if (!named.every((setting) => /^!?authenticate$/u.test(setting))) {
    return 'unknown';
  }
  return named.at(-1) === '!authenticate' ? 'allowed' : 'password-required';
}

// sudoers takes the last matching rule, so a password rule after the one for every command decides
// for its own commands. A rule with a condition this does not know leaves the answer unknown.
function fullPermission(listing: string): Permission {
  const [preamble = '', ...entries] = listing.split(/\nSudoers entry:[^\n]*\n/u);
  if (!entries.length) {
    return 'unknown';
  }
  const untagged = untaggedPermission(preamble);
  for (const entry of entries.toReversed()) {
    const [runAs, ...rest] = entry.trimEnd().split('\n');
    const start = rest.indexOf('    Commands:');
    const commands = rest.slice(start + 1);
    const settings = rest.slice(0, start).filter((line) => !line.startsWith('    RunAsGroups: '));
    const options = settings.flatMap((line) => line.replace(/^ {4}Options: /u, '').split(', '));
    if (
      start === -1 ||
      !/^ {4}RunAsUsers: (?:ALL|root)$/u.test(runAs ?? '') ||
      options.some((option) => !['authenticate', '!authenticate', 'setenv'].includes(option)) ||
      !commands.length ||
      !commands.every((command) => /^\t[^!]/u.test(command))
    ) {
      return 'unknown';
    }
    const permission = options.includes('authenticate')
      ? 'password-required'
      : options.includes('!authenticate')
        ? 'allowed'
        : untagged;
    if (permission !== 'allowed') {
      return permission;
    }
    if (commands.includes('\tALL')) {
      return 'allowed';
    }
  }
  return 'denied';
}

function authentication(lines: string[]): Permission {
  const prefix = '    Options: ';
  const flags = lines
    .filter((line) => line.startsWith(prefix))
    .flatMap((line) => line.slice(prefix.length).split(', '))
    .filter((flag) => flag === 'authenticate' || flag === '!authenticate');
  if (flags.length !== 1) {
    return 'unknown';
  }
  return flags[0] === '!authenticate' ? 'allowed' : 'password-required';
}

// sudoers takes the last matching rule. Recognize only unconditional, literal
// root entries here. Stop at an ambiguous later rule rather than interpreting
// wildcards, aliases, timestamps or other sudoers policy ourselves.
function listedPermission(listing: string, call: SudoCommand, refused: boolean): Permission {
  const target = [call.command, ...call.args].join(' ');
  const entries = listing.split('\nSudoers entry:\n').slice(1);
  for (const entry of entries.toReversed()) {
    const lines = entry.replace(/\n+$/u, '').split('\n');
    const start = lines.indexOf('    Commands:');
    if (
      lines[0] !== '    RunAsUsers: root' ||
      !(start === 1 || (start === 2 && lines[1]?.startsWith('    Options: ')))
    ) {
      return 'unknown';
    }
    for (const row of lines.slice(start + 1).toReversed()) {
      if (row.endsWith(' ""')) {
        if (!call.args.length && row === `\t${target} ""`) {
          return authentication(lines);
        }
        if (call.args.length && call.args.join(' ')) {
          continue;
        }
        return 'unknown';
      }
      const command = row.slice(1);
      if (!/^\t\/[a-zA-Z0-9_+./@ -]+$/u.test(row) || command.endsWith('/')) {
        return 'unknown';
      }
      if (command === target) {
        return authentication(lines);
      }
      // An unqualified path can also allow arguments. Alternate paths
      // can name the same executable, so only skip disjoint arguments.
      const space = command.indexOf(' ');
      if (space === -1 || command.slice(space + 1) === call.args.join(' ')) {
        return 'unknown';
      }
    }
  }
  return entries.length && refused ? 'denied' : 'unknown';
}
