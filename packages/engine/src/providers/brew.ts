import type { CaptureContext, Provider } from '../capture/types.js';

type BrewFormula = {
  name: string;
  full_name: string;
  tap: string;
  installed: { version: string; installed_on_request: boolean }[];
};
type BrewCask = {
  token: string;
  full_token: string;
  tap: string;
  installed: string | null;
  artifacts?: unknown[];
};
export type BrewInfo = {
  formulae: BrewFormula[];
  casks: BrewCask[];
};

/** `brew info` for everything installed, shared by the brew and apps providers. Undefined without brew. */
export function brewInfo(ctx: CaptureContext): Promise<BrewInfo | undefined> {
  return ctx.memo('brew-info', async () => {
    const result = await ctx.run('brew', ['info', '--json=v2', '--installed']);
    if (result === undefined) {
      return undefined;
    }
    if (result.code !== 0) {
      throw new Error(`brew info failed: ${result.stderr.trim()}`);
    }
    return JSON.parse(result.stdout) as BrewInfo;
  });
}

export const brew: Provider = {
  id: 'packages.brew',
  description: 'Homebrew taps, formulae, and casks.',
  appliesTo: () => true,
  async capture(ctx) {
    const info = await brewInfo(ctx);
    if (info === undefined) {
      return { status: 'absent', summary: 'Homebrew is not installed' };
    }
    const [prefix, taps] = await Promise.all([
      ctx.run('brew', ['--prefix']),
      ctx.run('brew', ['tap']),
    ]);
    const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
    const requested = info.formulae
      .filter((f) => f.installed.some((i) => i.installed_on_request))
      .map((f) => ({ name: f.full_name, version: f.installed[0]?.version ?? null }))
      .toSorted(byName);
    const dependencies = info.formulae
      .filter((f) => !f.installed.some((i) => i.installed_on_request))
      .map((f) => f.full_name)
      .toSorted();
    // Casks update themselves (auto_updates), so only formulae are checked for newer releases.
    const outdatedRun = await ctx.run('brew', ['outdated', '--formula', '--json=v2']);
    const outdatedText =
      outdatedRun?.code === 0
        ? outdatedRun.stdout.slice(Math.max(0, outdatedRun.stdout.indexOf('{')))
        : '';
    const outdated =
      outdatedText === ''
        ? []
        : (
            JSON.parse(outdatedText) as {
              formulae: { name: string; installed_versions: string[]; current_version: string }[];
            }
          ).formulae
            .map((f) => ({
              name: f.name,
              current: f.installed_versions.at(-1) ?? null,
              latest: f.current_version,
            }))
            .toSorted((a, b) => a.name.localeCompare(b.name));
    const casks = info.casks
      .map((c) => ({ name: c.full_token, version: c.installed }))
      .toSorted(byName);
    return {
      status: 'captured',
      summary: `${requested.length} formulae, ${casks.length} casks, ${dependencies.length} dependencies`,
      data: {
        prefix: prefix?.stdout.trim() ?? null,
        taps: (taps?.stdout ?? '').split('\n').filter(Boolean).toSorted(),
        formulae: requested,
        casks,
        dependencies,
        outdated,
      },
    };
  },
};
