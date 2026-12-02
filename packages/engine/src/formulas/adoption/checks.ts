import { z } from 'zod';

import type { Formula } from '../../formula/formula.js';
import { accountName, mustRun } from './shared.js';

// The adoption formulas that only check: a failed check is not something a program on the machine
// can fix, so apply fails, naming what a person has to do.

const accountInputs = z.strictObject({ account: accountName });

export type AccountInputs = z.infer<typeof accountInputs>;

/** Who the login is, and whether its sudo ran a command without asking a password. */
export type LoginFound = { account: string; sudo: boolean };

/**
 * The Hub can log in as its account and use sudo without a password (ADR-0033): the barrier after
 * the Hub sets up its access. The Hub carries it out as its own account, through a new login with
 * its own key, so a pass proves the key, the account, and its sudo rule together. `sudo -k -n`
 * ignores a cached credential and never asks: a rule that needs a password fails it.
 */
export const accessLogin: Formula<AccountInputs, LoginFound> = {
  name: 'access.login',
  version: 1,
  privilege: 'ssh-access',
  inputs: accountInputs,
  subject: (inputs) => inputs.account,
  describe: (inputs) => `log in as ${inputs.account} and use sudo without a password`,
  async probe(ctx) {
    const account = (await mustRun(ctx.executor, 'id', ['-un'])).stdout.trim();
    const sudo = await ctx.executor.run('sudo', ['-k', '-n', '/bin/sh', '-c', ':']);
    return { known: true, found: { account, sudo: sudo?.code === 0 } };
  },
  check: (inputs, found) => found.account === inputs.account && found.sudo,
  apply: async (_ctx, inputs, found) => ({
    ok: false,
    detail:
      found.account === inputs.account
        ? `sudo asked ${inputs.account} for a password, so its sudo rule is not in place`
        : `the Hub's key logged in as ${found.account}, not ${inputs.account}`,
  }),
};

/** Whether `sudo -n -l` listed the account's rules without a password, and what it listed. */
export type PasswordlessFound = { passwordless: boolean; listing?: string };

/**
 * No sudo rule lets the account run a command without a password (ADR-0033), checked before the
 * Agent is installed for it, since even one narrow rule can give root. Carried out as the account.
 * With sudo's default `listpw=any`, `sudo -n -l` lists the rules without a password only when at
 * least one of them needs none; an account with no rules, or only rules that ask a password, makes
 * it fail, and so passes, as does a machine with no sudo.
 */
export const accessNoPasswordlessSudo: Formula<AccountInputs, PasswordlessFound> = {
  name: 'access.no-passwordless-sudo',
  version: 1,
  privilege: 'user',
  inputs: accountInputs,
  subject: (inputs) => inputs.account,
  describe: (inputs) => `check that ${inputs.account} has no sudo rule without a password`,
  async probe(ctx) {
    const listed = await ctx.executor.run('sudo', ['-k', '-n', '-l']);
    return {
      known: true,
      found:
        listed?.code === 0
          ? { passwordless: true, listing: listed.stdout.trim() }
          : { passwordless: false },
    };
  },
  check: (_inputs, found) => !found.passwordless,
  apply: async (_ctx, inputs, found) => ({
    ok: false,
    detail: `${inputs.account} has a sudo rule that runs without a password, which would give the Agent root; remove it, then adopt again. sudo -n -l listed: ${found.listing ?? ''}`,
  }),
};
