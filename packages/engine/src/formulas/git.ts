import { posix } from 'node:path';

import { z } from 'zod';

import { redactValue } from '../capture/redact.js';
import { errorLines } from '../executor/output.js';
import type { Formula } from '../formula/formula.js';

const gitInputs = z.object({
  /** As git names it: section and key lowercased, such as `init.defaultbranch`. */
  key: z.string().min(1),
  value: z.string(),
});

export type GitInputs = z.infer<typeof gitInputs>;

/** Each value the global config gives the key, with the file it is set in. */
export type GitFound = { origin: string; value: string }[];

/** The last part of a key, which names what its value is: `token` in `github.token`. */
const lastSegment = (key: string): string => key.slice(key.lastIndexOf('.') + 1);

/** The value as capture's redaction shows it under the key's name. */
const shownValue = (key: string, value: string): string => {
  const name = lastSegment(key);
  return (redactValue({ [name]: value }) as Record<string, string>)[name] ?? value;
};

/**
 * Parses `git config --null --show-origin` output: `file:<path>` and the value, each ended by NUL.
 */
function parseOrigins(stdout: string): GitFound {
  const parts = stdout.split('\0');
  const found: GitFound = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    found.push({ origin: parts[i]!.replace(/^file:/, ''), value: parts[i + 1]! });
  }
  return found;
}

/**
 * One key of the global git config, set to exactly one value with git itself (ADR-0024); every
 * other key is kept. `--replace-all` writes ~/.gitconfig, so a value set anywhere else, such as
 * ~/.config/git/config or an included file, is a shape it does not know.
 */
export const gitConfig: Formula<GitInputs, GitFound> = {
  name: 'git.config',
  version: 1,
  privilege: 'user',
  inputs: gitInputs,
  subject: (inputs) => inputs.key,
  describe: (inputs) => `git config --global ${inputs.key}`,
  redact: (inputs) => ({ ...inputs, value: shownValue(inputs.key, inputs.value) }),
  async probe(ctx, inputs) {
    const { home } = ctx.executor;
    const result = await ctx.executor.run(
      'git',
      ['config', '--global', '--null', '--show-origin', '--get-all', inputs.key],
      { cwd: home },
    );
    if (result === undefined) {
      throw new Error('git is not installed');
    }
    if (result.code === 1 && result.stdout === '' && result.stderr === '') {
      return { known: true, found: [] };
    }
    if (result.code !== 0) {
      throw new Error(`git could not read ${inputs.key}: ${errorLines(result)}`);
    }
    const found = parseOrigins(result.stdout);
    const gitconfig = posix.join(home, '.gitconfig');
    const elsewhere = found.filter((f) => f.origin !== gitconfig);
    if (elsewhere.length > 0) {
      return {
        known: false,
        reason: `${inputs.key} is set in ${[...new Set(elsewhere.map((f) => f.origin))].join(', ')}, which git config --global --replace-all does not write`,
        // Keyed by the key's name, so structural redaction hides a secret value.
        findings: found.map((f) => ({ origin: f.origin, [lastSegment(inputs.key)]: f.value })),
      };
    }
    return { known: true, found };
  },
  check: (inputs, found) => found.length === 1 && found[0]?.value === inputs.value,
  async apply(ctx, inputs) {
    const saved = [
      await ctx.backup('~/.gitconfig'),
      await ctx.backup('~/.config/git/config'),
    ].filter((s) => s !== null);
    const result = await ctx.executor.run(
      'git',
      ['config', '--global', '--replace-all', inputs.key, inputs.value],
      { cwd: ctx.executor.home },
    );
    if (result === undefined) {
      return { ok: false, detail: 'git is not installed' };
    }
    if (result.code !== 0) {
      return { ok: false, detail: `${inputs.key}: ${errorLines(result)}` };
    }
    const backup = saved.length === 0 ? '' : `; backup in ${saved.join(', ')}`;
    return { ok: true, detail: `set ${inputs.key}, kept every other key${backup}` };
  },
};
