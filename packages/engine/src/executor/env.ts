import { childPath } from './path.js';

/**
 * The environment every command runs with: the account's, plus the run's own variables. Its
 * `HOME` is the home given, which is the executor's, unless the run sets one. Its `PATH` is
 * `~/.local/bin`, where the standalone mise and the native Claude Code install land, since a
 * non-login shell may not have it yet, and then the entries of the `PATH` the program would
 * otherwise see, the run's when it sets one and else the account's, that start with `/`. A
 * relative entry would be looked up in the working folder, which can be an untrusted workspace.
 */
export function commandEnv(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  const localBin = childPath(home, '.local/bin');
  const path = (extra.PATH ?? env.PATH ?? '')
    .split(':')
    .filter((entry) => entry.startsWith('/') && entry !== localBin);
  const base = Object.fromEntries(
    Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined),
  );
  return { ...base, HOME: home, ...extra, PATH: [localBin, ...path].join(':') };
}
