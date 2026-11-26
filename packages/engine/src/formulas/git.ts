import { posix } from 'node:path';

import { z } from 'zod';

import { redactValue } from '../capture/redact.js';
import { errorLines } from '../executor/output.js';
import type { Formula, FormulaContext } from '../formula/formula.js';

const gitInputs = z.object({
  /** As git names it: section and key lowercased, such as `init.defaultbranch`. */
  key: z.string().min(1),
  value: z.string(),
});

export type GitInputs = z.infer<typeof gitInputs>;

/**
 * Each value the global config gives the key, with the file it is set in, and the XDG config
 * file git reads, absolute.
 */
export type GitFound = { values: { origin: string; value: string }[]; xdg: string };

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
function parseOrigins(stdout: string): GitFound['values'] {
  const parts = stdout.split('\0');
  const found: GitFound['values'] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    found.push({ origin: parts[i]!.replace(/^file:/, ''), value: parts[i + 1]! });
  }
  return found;
}

/**
 * The XDG config file git reads: `$XDG_CONFIG_HOME/git/config` when the variable is set and not
 * empty, else `~/.config/git/config`. The variable is read with `printenv`, since a formula
 * reads the account's environment only through the executor.
 */
async function xdgConfigFile(ctx: FormulaContext): Promise<string> {
  const { home } = ctx.executor;
  const result = await ctx.executor.run('printenv', ['XDG_CONFIG_HOME'], { cwd: home });
  if (result === undefined) {
    throw new Error('printenv is not installed to find the XDG config file');
  }
  const value = result.code === 0 ? result.stdout.replace(/\n$/, '') : '';
  return posix.join(
    value === '' ? posix.join(home, '.config') : posix.resolve(home, value),
    'git/config',
  );
}

/**
 * One key of the global git config, set to exactly one value with git itself (ADR-0024); every
 * other key is kept. `--replace-all` writes ~/.gitconfig when it exists, the XDG config file when
 * only that exists, and a new ~/.gitconfig when neither does. Only ~/.gitconfig is a shape it
 * knows to write: an XDG config file with no ~/.gitconfig, either file as a symbolic link or
 * anything else that is not a file, and a value set anywhere but ~/.gitconfig, such as the XDG
 * file or an included file, each fail before anything is applied.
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
    const gitconfig = posix.join(home, '.gitconfig');
    const xdg = await xdgConfigFile(ctx);
    const files = {
      gitconfig: await ctx.executor.stat(gitconfig),
      xdg: await ctx.executor.stat(xdg),
    };
    for (const [path, info] of [
      [gitconfig, files.gitconfig],
      [xdg, files.xdg],
    ] as const) {
      if (info !== null && info.type !== 'file') {
        return {
          known: false,
          reason: `a ${info.type} is at ${path}, not a file, and git config would write through or fail on it`,
          findings: { path, type: info.type, linkTarget: info.linkTarget },
        };
      }
    }
    if (files.gitconfig === null && files.xdg !== null) {
      return {
        known: false,
        reason: `there is no ${gitconfig}, so git config --global would write ${xdg}`,
        findings: { gitconfig: null, xdg },
      };
    }
    const result = await ctx.executor.run(
      'git',
      ['config', '--global', '--null', '--show-origin', '--get-all', inputs.key],
      { cwd: home },
    );
    if (result === undefined) {
      throw new Error('git is not installed');
    }
    if (result.code === 1 && result.stdout === '' && result.stderr === '') {
      return { known: true, found: { values: [], xdg } };
    }
    if (result.code !== 0) {
      throw new Error(`git could not read ${inputs.key}: ${errorLines(result)}`);
    }
    const found = parseOrigins(result.stdout);
    const elsewhere = found.filter((f) => f.origin !== gitconfig);
    if (elsewhere.length > 0) {
      return {
        known: false,
        reason: `${inputs.key} is set in ${[...new Set(elsewhere.map((f) => f.origin))].join(', ')}, which git config --global --replace-all does not write`,
        // Keyed by the key's name, so structural redaction hides a secret value.
        findings: found.map((f) => ({ origin: f.origin, [lastSegment(inputs.key)]: f.value })),
      };
    }
    return { known: true, found: { values: found, xdg } };
  },
  check: (inputs, found) => found.values.length === 1 && found.values[0]?.value === inputs.value,
  async apply(ctx, inputs, found) {
    const saved = [await ctx.backup('~/.gitconfig'), await ctx.backup(found.xdg)].filter(
      (s) => s !== null,
    );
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
