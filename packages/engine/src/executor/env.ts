/**
 * The environment every command runs with: the operator's, plus `~/.local/bin` on PATH, where the
 * standalone mise and the native Claude Code install land, since a non-login shell may not have it
 * yet.
 */
export function commandEnv(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  const localBin = `${home}/.local/bin`;
  const path = (env.PATH ?? '').split(':').filter((p) => p !== '' && p !== localBin);
  const base = Object.fromEntries(
    Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined),
  );
  return { ...base, PATH: [localBin, ...path].join(':'), ...extra };
}
