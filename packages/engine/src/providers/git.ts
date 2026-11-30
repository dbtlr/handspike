import { homeRelative } from '../capture/home.js';
import { redactValue } from '../capture/redact.js';
import type { Provider } from '../capture/types.js';

/**
 * Parses `git config --null --list`: entries end in NUL, each `key\nvalue`. A key with no value
 * (`[core] bare`) means true to git and is recorded as an empty string. A key set twice keeps every value.
 */
export function parseGitConfig(listing: string): Record<string, string[]> {
  const values: Record<string, string[]> = {};
  for (const entry of listing.split('\0')) {
    if (entry === '') {
      continue;
    }
    const newline = entry.indexOf('\n');
    const key = newline === -1 ? entry : entry.slice(0, newline);
    const value = newline === -1 ? '' : entry.slice(newline + 1);
    (values[key] ??= []).push(value);
  }
  return values;
}

/** The user's global git config, which handspike shares with git and gh (ADR-0024). */
export const git: Provider = {
  id: 'git',
  description: 'Global git config: the keys in ~/.gitconfig and ~/.config/git/config.',
  appliesTo: () => true,
  async capture(ctx) {
    const version = await ctx.run('git', ['--version']);
    if (version === undefined) {
      return { status: 'absent', summary: 'git is not installed' };
    }
    const listed = await ctx.run('git', ['config', '--global', '--null', '--list'], {
      cwd: ctx.home,
    });
    // git exits non-zero when no global config file exists yet; that is an empty config.
    const values = listed?.code === 0 ? parseGitConfig(listed.stdout) : {};
    const sorted = Object.fromEntries(
      Object.entries(values).toSorted(([a], [b]) => a.localeCompare(b)),
    );
    return {
      status: 'captured',
      summary: `${Object.keys(sorted).length} global keys`,
      data: {
        version: version.stdout.trim().replace(/^git version /, ''),
        values: redactValue(homeRelative(sorted, ctx.home)),
      },
    };
  },
};
