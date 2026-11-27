import { existsSync } from 'node:fs';

import { entries, isDir, tilde } from '../capture/files.js';
import type { CaptureContext, Provider } from '../capture/types.js';
import { resolvePath } from '../executor/executor.js';
import { childPath } from '../executor/path.js';
import { isT3Project, t3Program } from '../workspace/t3.js';

/** Project files that mark how a workspace is set up, recorded as present or not. */
const markers = [
  'mise.toml',
  '.mise.toml',
  '.tool-versions',
  '.env.example',
  '.agents',
  '.claude',
  'AGENTS.md',
  'CLAUDE.md',
];

export const miseConfigs = ['mise.toml', '.mise.toml', '.tool-versions'];

type MiseEntry = {
  version: string;
  requested_version?: string;
  installed?: boolean;
  source?: { path?: string };
};

/** Whether mise trusts the workspace's config, and the tools it asks for that are not installed. */
export async function miseStatus(
  run: CaptureContext['run'],
  dir: string,
): Promise<{ trusted: boolean | null; missing: string[] }> {
  const shown = await run('mise', ['trust', '--show'], { cwd: dir });
  const line =
    shown?.code === 0 ? shown.stdout.split('\n').find((l) => l.includes(':')) : undefined;
  const trusted = line === undefined ? null : !/untrusted/.test(line);
  const listed = await run('mise', ['ls', '--current', '--json'], { cwd: dir });
  const tools =
    listed?.code === 0 ? (JSON.parse(listed.stdout || '{}') as Record<string, MiseEntry[]>) : {};
  const missing = Object.entries(tools)
    .flatMap(([name, versions]) =>
      versions
        .filter((v) => v.installed === false && v.source?.path?.startsWith(dir))
        .map((v) => `${name}@${v.requested_version ?? v.version}`),
    )
    .toSorted();
  return { trusted, missing };
}

async function git(ctx: CaptureContext, dir: string, args: string[]): Promise<string | null> {
  const result = await ctx.run('git', ['-C', dir, ...args]);
  return result?.code === 0 ? result.stdout.trim() || null : null;
}

export const workspaces: Provider = {
  id: 'workspaces',
  description:
    'Coding workspaces under the declared root: remotes, branches, setup files, mise trust, and T3 Code projects.',
  appliesTo: () => true,
  async capture(ctx) {
    const root = resolvePath(ctx, ctx.workspaceRoot);
    const t3 = t3Program(ctx.home);
    // Captured, not absent, so the plan still knows about t3 for the workspaces it clones.
    if (!isDir(root)) {
      return {
        status: 'captured',
        summary: `${tilde(ctx.home, root)} does not exist`,
        data: { root: tilde(ctx.home, root), t3, workspaces: [] },
      };
    }
    const found = [];
    for (const name of await entries(root)) {
      const dir = childPath(root, name);
      if (!isDir(dir)) {
        continue;
      }
      const isRepo = existsSync(childPath(dir, '.git'));
      found.push({
        name,
        path: tilde(ctx.home, dir),
        git: isRepo
          ? {
              remote: await git(ctx, dir, ['remote', 'get-url', 'origin']),
              branch: await git(ctx, dir, ['branch', '--show-current']),
            }
          : null,
        markers: markers.filter((m) => existsSync(childPath(dir, m))),
        mise: miseConfigs.some((m) => existsSync(childPath(dir, m)))
          ? await miseStatus(ctx.run, dir)
          : null,
        t3Project: t3 === null ? null : await isT3Project(ctx.run, resolvePath(ctx, t3), dir),
      });
    }
    const repos = found.filter((w) => w.git !== null).length;
    return {
      status: 'captured',
      summary: `${found.length} workspaces (${repos} git repos)`,
      data: { root: tilde(ctx.home, root), t3, workspaces: found },
    };
  },
};
