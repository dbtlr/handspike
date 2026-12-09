import { z } from 'zod';

import { homeRelative } from '../capture/home.js';
import { redactValue } from '../capture/redact.js';
import { errorLines } from '../executor/output.js';
import { childPath } from '../executor/path.js';
import type { Drift, Formula, FormulaContext } from '../formula/formula.js';

const gitInputs = z.strictObject({
  /** As git names it: section and key lowercased, such as `init.defaultbranch`. */
  key: z.string().min(1),
  value: z.string(),
});

export type GitInputs = z.infer<typeof gitInputs>;

/** Each value the global config gives the key, with the file it is set in. */
export type GitFound = { values: { origin: string; value: string }[] };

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
 * The account's value of an environment variable, '' when it is set but empty, or undefined when
 * it is unset: `printenv` exits 0 for a set variable and 1 for an unset one. Read with `printenv`,
 * since a formula reads the account's environment only through the executor.
 */
async function envValue(ctx: FormulaContext, name: string): Promise<string | undefined> {
  const result = await ctx.executor.run('printenv', [name], { cwd: ctx.executor.home });
  if (result === undefined) {
    throw new Error(`printenv is not installed to read ${name}`);
  }
  return result.code === 0 ? result.stdout.replace(/\n$/, '') : undefined;
}

/**
 * The XDG config file git 2.56 reads: `$XDG_CONFIG_HOME/git/config` when the variable is
 * absolute, `~/.config/git/config` when it is unset or empty, and none at all when it is
 * relative, since git then reads no XDG file. An absolute value goes through the executor's path
 * rule (ADR-0034), so one with a `..` part is a value handspike cannot name a file by, and so is
 * one that holds the replacement character U+FFFD, which stands for bytes that were not valid
 * UTF-8: each is given as `unknown`, with the reason, for the probe to report.
 */
async function xdgConfigFile(
  ctx: FormulaContext,
): Promise<string | null | { unknown: string; value: string }> {
  const value = (await envValue(ctx, 'XDG_CONFIG_HOME')) ?? '';
  if (value === '') {
    return childPath(ctx.executor.home, '.config/git/config');
  }
  if (!value.startsWith('/')) {
    return null;
  }
  if (value.includes('\uFFFD')) {
    return { unknown: 'it holds bytes that are not valid UTF-8', value };
  }
  try {
    return childPath(value, 'git/config');
  } catch (error) {
    return { unknown: error instanceof Error ? error.message : String(error), value };
  }
}

/**
 * One key of the global git config, set to exactly one value with git itself (ADR-0024); every
 * other key is kept. `--replace-all` writes ~/.gitconfig when it exists, the XDG config file when
 * only that exists, and a new ~/.gitconfig when neither does. Only ~/.gitconfig is a shape it
 * knows to write, and the only file it checks and backs up: a GIT_CONFIG_GLOBAL in the
 * environment, even an empty one, which makes git write another file or none, a ~/.gitconfig
 * that is a symbolic link or anything else that is not a file, anything at the XDG config file
 * with no ~/.gitconfig, and a value set anywhere but ~/.gitconfig, such as the XDG file or a file
 * it includes, which the probe reads with `--includes`, each fail before anything is applied.
 */
export const gitConfig: Formula<GitInputs, GitFound> = {
  name: 'git.config',
  version: 2,
  privilege: 'user',
  inputs: gitInputs,
  subject: (inputs) => inputs.key,
  describe: (inputs) => `git config --global ${inputs.key}`,
  redact: (inputs) => ({ ...inputs, value: shownValue(inputs.key, inputs.value) }),
  async probe(ctx, inputs) {
    const { home } = ctx.executor;
    const override = await envValue(ctx, 'GIT_CONFIG_GLOBAL');
    if (override !== undefined) {
      return {
        known: false,
        reason:
          override === ''
            ? 'GIT_CONFIG_GLOBAL is set but empty, so git config --global has no file to write, and handspike does not yet manage an overridden global config'
            : `GIT_CONFIG_GLOBAL is ${override}, so git config --global writes that file, and handspike does not yet manage an overridden global config`,
        findings: { GIT_CONFIG_GLOBAL: override },
      };
    }
    const gitconfig = childPath(home, '.gitconfig');
    const found = await ctx.executor.stat(gitconfig);
    if (found !== null && found.type !== 'file') {
      return {
        known: false,
        reason: `a ${found.type} is at ${gitconfig}, not a file, and git config would write through or fail on it`,
        findings: { path: gitconfig, type: found.type, linkTarget: found.linkTarget },
      };
    }
    if (found === null) {
      const xdg = await xdgConfigFile(ctx);
      if (xdg !== null && typeof xdg === 'object') {
        return {
          known: false,
          reason: `there is no ${gitconfig}, and XDG_CONFIG_HOME names no file handspike can check: ${xdg.unknown}`,
          findings: { XDG_CONFIG_HOME: xdg.value },
        };
      }
      const info = xdg === null ? null : await ctx.executor.stat(xdg);
      if (info !== null) {
        return {
          known: false,
          reason: `there is no ${gitconfig}, so git config --global would write the ${info.type} at ${xdg}`,
          findings: { gitconfig: null, xdg, type: info.type, linkTarget: info.linkTarget },
        };
      }
    }
    // With a scope given, git reads an included file only when told to, and git itself uses it.
    const result = await ctx.executor.run(
      'git',
      ['config', '--global', '--includes', '--null', '--show-origin', '--get-all', inputs.key],
      { cwd: home },
    );
    if (result === undefined) {
      throw new Error('git is not installed');
    }
    if (result.code === 1 && result.stdout === '' && result.stderr === '') {
      return { known: true, found: { values: [] } };
    }
    if (result.code !== 0) {
      throw new Error(`git could not read ${inputs.key}: ${errorLines(result)}`);
    }
    const values = parseOrigins(result.stdout);
    // Git puts `/.gitconfig` after `HOME` as text, so a home of `/` gives an origin of
    // `//.gitconfig`: a repeated slash names the same file.
    const elsewhere = values.filter((f) => f.origin.replace(/\/{2,}/g, '/') !== gitconfig);
    if (elsewhere.length > 0) {
      return {
        known: false,
        reason: `${inputs.key} is set in ${[...new Set(elsewhere.map((f) => f.origin))].join(', ')}, which git config --global --replace-all does not write`,
        // Keyed by the key's name, so structural redaction hides a secret value.
        findings: values.map((f) => ({ origin: f.origin, [lastSegment(inputs.key)]: f.value })),
      };
    }
    return { known: true, found: { values } };
  },
  // Both sides are compared in the captured `~/` form (ADR-0039).
  check: (inputs, found, home) =>
    found.values.length === 1 &&
    homeRelative(found.values[0]?.value, home) === homeRelative(inputs.value, home),
  // The value as capture shows it under the key's name, a fingerprint for a secret, on both sides.
  drift: {
    recorded: gitInputs,
    record: (inputs, _found, home) => ({
      key: inputs.key,
      value: shownValue(inputs.key, homeRelative(inputs.value, home)),
    }),
    async probe(ctx, recorded) {
      // The probe reads the key alone; the value is only what its check compares.
      const probed = await gitConfig.probe(ctx, { key: recorded.key, value: '' });
      if (!probed.known) {
        return probed;
      }
      const { home } = ctx.executor;
      const values = probed.found.values.map((v) => ({
        origin: v.origin,
        value: shownValue(recorded.key, homeRelative(v.value, home)),
      }));
      return { known: true, found: { values } };
    },
    holds: (recorded, found, home) =>
      found.values.length === 1 && found.values[0]?.value === homeRelative(recorded.value, home),
  } satisfies Drift<GitInputs, GitFound, GitInputs>,
  async apply(ctx, inputs) {
    const saved = await ctx.backup('~/.gitconfig');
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
    const backup = saved === null ? '' : `; backup in ${saved}`;
    return { ok: true, detail: `set ${inputs.key}, kept every other key${backup}` };
  },
};
