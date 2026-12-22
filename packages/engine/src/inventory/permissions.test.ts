import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { scriptedExecutor } from '../executor/scripted.js';
import { checkFullPasswordlessSudo, checkPermission } from './permissions.js';

// Listings as sudo 1.9.16p2 on Debian 13 and sudo 1.9.13p2 on macOS 15 print them.
const debian = (...entries: string[]) => `Matching Defaults entries for user on node-a:
    env_reset, mail_badpass, use_pty

User user may run the following commands on node-a:

${entries.map((entry) => `Sudoers entry: /etc/sudoers\n${entry}`).join('\n')}`;
const macos = (...entries: string[]) => `User user may run the following commands on node-a:

${entries.map((entry) => `Sudoers entry:\n${entry}`).join('\n')}`;
const rule = (options: string | undefined, commands: string[], runAs = 'ALL') =>
  [
    `    RunAsUsers: ${runAs}`,
    ...(options === undefined ? [] : [`    Options: ${options}`]),
    '    Commands:',
    ...commands.map((command) => `\t${command}`),
    '',
  ].join('\n');

const group = `    RunAsUsers: ALL
    RunAsGroups: ALL
    Commands:
\tALL
`;
const everything = rule('!authenticate', ['ALL']);

function sudoListing(stdout: string, { code = 0, stderr = '' } = {}) {
  return scriptedExecutor(makeScratchDirectory('full-sudo'), {
    '/usr/bin/sudo': () => ({ code, stderr, stdout }),
  });
}

test.each([
  ['Debian, after the group rule', debian(group, everything), 'allowed'],
  ['macOS, after the group rule', macos(group, everything), 'allowed'],
  ['a rule for root alone', macos(rule('!authenticate', ['ALL'], 'root')), 'allowed'],
  ['with an environment allowance', macos(rule('setenv, !authenticate', ['ALL'])), 'allowed'],
  [
    'followed by a narrower passwordless rule',
    debian(everything, rule('!authenticate', ['/usr/bin/apt-get'], 'root')),
    'allowed',
  ],
  ['only a password rule', debian(group), 'password-required'],
  ['a password rule that comes last', debian(everything, group), 'password-required'],
  [
    'one command that still needs a password',
    macos(everything, rule('authenticate', ['/usr/sbin/visudo'])),
    'password-required',
  ],
  [
    'a password rule and one passwordless command',
    debian(group, rule('!authenticate', ['/usr/bin/apt-get'], 'root')),
    'password-required',
  ],
  ['only one passwordless command', debian(rule('!authenticate', ['/usr/bin/id'])), 'denied'],
  ['a negated command', macos(rule('!authenticate', ['ALL', '!/usr/bin/su'])), 'unknown'],
  ['a condition on the command', macos(rule('noexec, !authenticate', ['ALL'])), 'unknown'],
  ['another account', macos(everything, rule('!authenticate', ['ALL'], 'postgres')), 'unknown'],
  [
    'an unfamiliar line',
    macos(everything.replace('    Commands:', '    NotAfter: 20270101000000Z\n    Commands:')),
    'unknown',
  ],
  ['a listing without rules', 'User user may run the following commands on node-a:\n', 'unknown'],
])('full passwordless sudo: %s', async (_name, listing, answer) => {
  const executor = sudoListing(listing);
  expect(await checkFullPasswordlessSudo(executor)).toBe(answer);
  // It only lists the rules. No command runs as root, and nothing prompts.
  expect(executor.calls).toEqual([['/usr/bin/sudo', '-k', '-n', '-ll']]);
});

// `Defaults !authenticate` turns the password off for an entry that carries no tag of its own. sudo
// lists it once, above the entries, and leaves it out of their options.
const defaults = (settings: string, entries: string[], bound = '') =>
  debian(...entries)
    .replace('env_reset, mail_badpass, use_pty', settings)
    .replace(
      '\n\nUser user',
      `${bound && `\n\nRunas and Command-specific defaults for user:\n    ${bound}`}\n\nUser user`,
    );
const untagged = rule(undefined, ['ALL']);
const visudo = 'Defaults!/usr/sbin/visudo env_keep+="SUDO_EDITOR EDITOR VISUAL"';

test('full passwordless sudo: Defaults that ask for no password, as sudo 1.9.16p2 lists them', async () => {
  const listing = `Matching Defaults entries for user on node-a:
    !authenticate

Sudoers entry: sudoers
    RunAsUsers: ALL
    Commands:
\tALL
`;
  expect(await checkFullPasswordlessSudo(sudoListing(listing))).toBe('allowed');
});

test.each([
  ['among other settings', defaults('env_reset, !authenticate, use_pty', [untagged]), 'allowed'],
  [
    'with an environment allowance',
    defaults('!authenticate', [rule('setenv', ['ALL'])]),
    'allowed',
  ],
  ['with settings for one command', defaults('!authenticate', [untagged], visudo), 'allowed'],
  ['set again later', defaults('authenticate, !authenticate', [untagged]), 'allowed'],
  ['taken back later', defaults('!authenticate, authenticate', [untagged]), 'password-required'],
  [
    'under a rule that asks for a password',
    defaults('!authenticate', [rule('authenticate', ['ALL'])]),
    'password-required',
  ],
  [
    'with one command that still needs a password',
    defaults('!authenticate', [untagged, rule('authenticate', ['/usr/sbin/visudo'])]),
    'password-required',
  ],
  ['for one command', defaults('!authenticate', [rule(undefined, ['/usr/bin/id'])]), 'denied'],
  [
    'only in the text of another setting',
    defaults('badpass_message="no, !authenticate, sorry"', [untagged]),
    'password-required',
  ],
  [
    'beside a quoted setting that names it',
    defaults(String.raw`!authenticate, badpass_message="a \"b\", authenticate, c"`, [untagged]),
    'allowed',
  ],
  [
    'after a quote that does not close',
    defaults('badpass_message="no, !authenticate', [untagged]),
    'unknown',
  ],
  [
    'with a password for one command’s settings',
    defaults('!authenticate', [untagged], 'Defaults!/usr/sbin/visudo authenticate'),
    'unknown',
  ],
  [
    'with a password for one account’s settings',
    defaults('!authenticate', [untagged], 'Defaults>root authenticate'),
    'unknown',
  ],
  [
    'only for one command’s settings',
    defaults('env_reset', [untagged], 'Defaults!/usr/bin/id !authenticate'),
    'unknown',
  ],
  [
    'beside a rule with its own tag, whatever settings one command has',
    defaults('env_reset', [everything], 'Defaults!/usr/bin/id authenticate'),
    'allowed',
  ],
  ['on a second line', defaults('env_reset,\n    !authenticate', [untagged]), 'unknown'],
  [
    'in a form it does not know',
    defaults('!authenticate, authenticate=always', [untagged]),
    'unknown',
  ],
  ['under an unfamiliar heading', `Defaults: !authenticate\n\n${macos(untagged)}`, 'unknown'],
])('no password by default: %s', async (_name, listing, answer) => {
  expect(await checkFullPasswordlessSudo(sudoListing(listing))).toBe(answer);
});

test('a listing that sudo refuses or qualifies leaves the answer unknown', async () => {
  const refused = sudoListing('', { code: 1, stderr: 'sudo: a password is required\n' });
  expect(await checkFullPasswordlessSudo(refused)).toBe('unknown');
  const qualified = sudoListing(macos(everything), { stderr: 'sudo: unable to resolve host\n' });
  expect(await checkFullPasswordlessSudo(qualified)).toBe('unknown');
});

test('a long rule is read whole, though sudo wraps its listing for a narrow or unknown terminal', async () => {
  const long =
    '/usr/bin/systemctl restart example-application-server.service example-worker.service';
  const executor = scriptedExecutor(makeScratchDirectory('wide-sudo'), {
    '/usr/bin/sudo': (_args, options) => {
      const wide = Number(options?.env?.COLUMNS ?? 80) > long.length + 8;
      const shown = wide ? long : long.replace(' example-worker', '\n        example-worker');
      return {
        code: 0,
        stderr: '',
        stdout: macos(everything, rule('!authenticate', [shown], 'root')),
      };
    },
  });
  expect(await checkFullPasswordlessSudo(executor)).toBe('allowed');
});

test('old sudo on macOS confirms one command through a rule for every command', async () => {
  const listing = macos(group, everything);
  const executor = scriptedExecutor(makeScratchDirectory('old-sudo-all'), {
    '/usr/bin/sudo': (args) => ({
      code: 0,
      stderr: '',
      stdout: args.includes('--') ? '/usr/bin/touch /tmp/x\n' : listing,
    }),
  });
  expect(await checkPermission(executor, { args: ['/tmp/x'], command: '/usr/bin/touch' })).toBe(
    'allowed',
  );
});
