import { withoutUserInfo } from '../capture/redact.js';
import type { CaptureContext, Provider } from '../capture/types.js';

type BrewFormula = {
  name: string;
  full_name: string;
  tap: string | null;
  aliases: string[];
  oldnames: string[];
  installed: { version: string; installed_on_request: boolean }[];
};
type BrewCask = {
  token: string;
  full_token: string;
  tap: string | null;
  old_tokens: string[];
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
    const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
    const [prefix, tapInfo] = await Promise.all([
      ctx.run('brew', ['--prefix']),
      ctx.run('brew', ['tap-info', '--json', '--installed']),
    ]);
    // `tap-info --installed` also lists the official taps, with `installed` false when they are not tapped.
    const taps =
      tapInfo?.code === 0
        ? (
            JSON.parse(tapInfo.stdout) as {
              name: string;
              installed: boolean;
              remote?: string | null;
            }[]
          )
            .filter((t) => t.installed)
            // Without the user or token a remote can hold (ADR-0028).
            .map((t) => ({
              name: t.name,
              remote: t.remote == null ? null : withoutUserInfo(t.remote),
            }))
            .toSorted(byName)
        : [];
    const requested = info.formulae
      .filter((f) => f.installed.some((i) => i.installed_on_request))
      // The tap and the other names brew resolves to it, which the planner matches a declared name on.
      .map((f) => ({
        name: f.full_name,
        version: f.installed[0]?.version ?? null,
        tap: f.tap,
        aliases: f.aliases,
        oldnames: f.oldnames,
      }))
      .toSorted(byName);
    const dependencies = info.formulae
      .filter((f) => !f.installed.some((i) => i.installed_on_request))
      .map((f) => f.full_name)
      .toSorted();
    // Casks update themselves (auto_updates), so only formulae are checked for newer releases.
    const outdatedRun = await ctx.run('brew', ['outdated', '--formula', '--json=v2']);
    // `outdated` auto-updates Homebrew first, and the report of what changed goes to stdout ahead of
    // the JSON, so the JSON is read from its first `{`.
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
      .map((c) => ({
        name: c.full_token,
        version: c.installed,
        tap: c.tap,
        old_tokens: c.old_tokens,
      }))
      .toSorted(byName);
    return {
      status: 'captured',
      summary: `${requested.length} formulae, ${casks.length} casks, ${dependencies.length} dependencies`,
      data: {
        prefix: prefix?.stdout.trim() ?? null,
        taps,
        formulae: requested,
        casks,
        dependencies,
        outdated,
      },
    };
  },
};
