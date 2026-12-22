import { z } from 'zod';

import { errorLines } from '../../executor/output.js';
import type { Formula } from '../../formula/formula.js';
import { accountName, mustRun } from './shared.js';

// The adoption formulas that only check: a failed check is not something a program on the machine
// can fix, so apply fails, naming what a person has to do.

const accountInputs = z.strictObject({ account: accountName });

export type AccountInputs = z.infer<typeof accountInputs>;

const loginInputs = z.strictObject({
  account: accountName,
  /**
   * Whether the login must also use sudo without a password, as the Hub's own account does under
   * the server pattern. False for a Node that is one account, whose login needs no sudo at all.
   */
  sudo: z.boolean(),
});

export type LoginInputs = z.infer<typeof loginInputs>;

/** Who the login is, and whether its sudo ran a command as root without asking a password (null: not asked). */
export type LoginFound = { account: string; sudo: boolean | null };

/**
 * The Hub can log in as the account with its own key, and, when `sudo` asks for it, use sudo
 * without a password: the barrier after the Hub sets up its access. The Hub carries it
 * out through a new login with its own key, so a pass proves the key and the account, and with
 * `sudo` the account's sudo rule too. `sudo -k -n` ignores a cached credential and never asks: a
 * rule that needs a password fails it. Without `sudo` it runs no sudo at all.
 */
export const accessLogin: Formula<LoginInputs, LoginFound> = {
  name: 'access.login',
  version: 1,
  privilege: 'ssh-access',
  inputs: loginInputs,
  subject: (inputs) => inputs.account,
  describe: (inputs) =>
    inputs.sudo
      ? `log in as ${inputs.account} and use sudo without a password`
      : `log in as ${inputs.account}`,
  async probe(ctx, inputs) {
    const account = (await mustRun(ctx.executor, 'id', ['-un'])).stdout.trim();
    if (!inputs.sudo) {
      return { known: true, found: { account, sudo: null } };
    }
    const sudo = await ctx.executor.run('sudo', ['-k', '-n', '-u', 'root', '/bin/sh', '-c', ':']);
    return { known: true, found: { account, sudo: sudo?.code === 0 } };
  },
  check: (inputs, found) =>
    found.account === inputs.account && (!inputs.sudo || found.sudo === true),
  apply: async (_ctx, inputs, found) => ({
    ok: false,
    detail:
      found.account === inputs.account
        ? `sudo asked ${inputs.account} for a password, so its sudo rule is not in place`
        : `the Hub's key logged in as ${found.account}, not ${inputs.account}`,
  }),
};

/** Whether the account's sudo rights let it run a command without a password, and what sudo listed. */
export type PasswordlessFound = { passwordless: boolean; listing: string };

// The Defaults part of `sudo -l -U`'s listing: the lines before the one that opens the rules.
function defaultsOf(listing: string): string {
  const rules = listing.search(/^User \S+ may run the following commands/mu);
  return rules === -1 ? listing : listing.slice(0, rules);
}

// What `sudo -l -U` prints for an account with no sudo rights at all: one line, naming the account. Text a rule or a
// Default carries can hold the same words, so only an answer that is nothing else counts.
const noRights = (account: string, answer: string): boolean =>
  new RegExp(`^User ${account} is not allowed to run sudo on \\S+\\.$`, 'u').test(answer);

/**
 * No sudo right lets the account run a command without a password, checked before the
 * Agent is installed for it, since even one narrow rule can give root. Carried out as root, which
 * lists the account's rights with `sudo -l -U <account>` whatever the sudoers' `listpw` says: a
 * rule tagged `NOPASSWD`, or matching Defaults that carry `!authenticate`, fails it. An account
 * with no sudo rights passes; a listing sudo cannot give, or a machine with no sudo, is a shape it
 * does not know.
 */
export const accessNoPasswordlessSudo: Formula<AccountInputs, PasswordlessFound> = {
  name: 'access.no-passwordless-sudo',
  version: 1,
  privilege: 'sudo',
  inputs: accountInputs,
  subject: (inputs) => inputs.account,
  describe: (inputs) => `check that ${inputs.account} has no sudo rule without a password`,
  async probe(ctx, inputs) {
    // An account with user ID 0 is root, whatever it is named, and needs no sudo rule at all.
    const id = await ctx.executor.run('id', ['-u', inputs.account]);
    // A user ID is a whole number below 2^32 - 1, which both systems keep for "no ID".
    const uid = id?.code === 0 && /^\d+$/u.test(id.stdout.trim()) ? Number(id.stdout.trim()) : -1;
    if (id === undefined || uid < 0 || uid >= 4_294_967_295) {
      return {
        known: false,
        reason: `id could not give ${inputs.account}'s user ID`,
        findings: {
          account: inputs.account,
          id: id === undefined ? 'not installed' : errorLines(id),
        },
      };
    }
    if (uid === 0) {
      return {
        known: true,
        found: { passwordless: true, listing: `${inputs.account} has user ID 0: it is root` },
      };
    }
    const listed = await ctx.executor.run('sudo', ['-l', '-U', inputs.account]);
    if (
      listed !== undefined &&
      noRights(inputs.account, `${listed.stdout}${listed.stderr}`.trim())
    ) {
      return { known: true, found: { passwordless: false, listing: listed.stdout.trim() } };
    }
    if (listed?.code !== 0) {
      return {
        known: false,
        reason: `sudo could not list ${inputs.account}'s rights`,
        findings: {
          account: inputs.account,
          sudo: listed === undefined ? 'not installed' : errorLines(listed),
        },
      };
    }
    const listing = listed.stdout.trim();
    return {
      known: true,
      found: {
        // `exempt_group` waives the password for its members without a NOPASSWD tag; any matching
        // Default that names it stops adoption, member or not, since root's listing cannot tell.
        passwordless:
          /\bNOPASSWD\b/.test(listing) ||
          /!authenticate\b/.test(listing) ||
          /\bexempt_group\b/.test(defaultsOf(listing)),
        listing,
      },
    };
  },
  check: (_inputs, found) => !found.passwordless,
  apply: async (_ctx, inputs, found) => ({
    ok: false,
    detail: found.listing.endsWith('it is root')
      ? `${found.listing}, and the Agent never runs as root; declare another account to manage.`
      : `${inputs.account} has a sudo rule that runs without a password, which would give the Agent root; remove it, then adopt again. sudo -l -U ${inputs.account} listed: ${found.listing}`,
  }),
};
