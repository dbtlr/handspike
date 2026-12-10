import { entries, isDir, tilde } from '../capture/files.js';
import type { CaptureContext, Provider } from '../capture/types.js';
import { resolvePath } from '../executor/executor.js';
import type { Executor } from '../executor/executor.js';
import { childPath } from '../executor/path.js';
import { missingOwnTools, ownConfigNames, ownConfigs, trustOf } from '../formulas/mise-dir.js';
import {
  gitIn,
  isTopOfWorkTree,
  originArgs,
  originUrls,
  singleOrigin,
  topArgs,
} from '../formulas/workspace.js';
import { isT3Project, t3Program } from '../workspace/t3.js';

/** Project files that mark how a workspace is set up, recorded as present or not. */
const markers = [...ownConfigNames, '.env.example', '.agents', '.claude', 'AGENTS.md', 'CLAUDE.md'];

/**
 * Whether mise trusts the folder's own config, null when mise cannot say, and the tools that config
 * asks for that are not installed; null when the folder has no config of its own. It reads the
 * folder as `mise.trust` and `mise.dir-tools` probe it, so the plan asks for what a run changes.
 */
export async function miseStatus(
  executor: Pick<Executor, 'home' | 'run' | 'stat' | 'physicalPath'>,
  dir: string,
): Promise<{ trusted: boolean | null; missing: string[] } | null> {
  const own = await ownConfigs(executor, dir);
  if (own.length === 0) {
    return null;
  }
  const shown = await executor.run('mise', ['trust', '--show'], { cwd: dir });
  const status = shown?.code === 0 ? await trustOf(executor, dir, shown.stdout) : null;
  const listed = await executor.run('mise', ['ls', '--current', '--json'], { cwd: dir });
  return {
    trusted: status === 'trusted' ? true : status === 'untrusted' ? false : null,
    missing: (listed?.code === 0 ? missingOwnTools(listed.stdout, own) : null) ?? [],
  };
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
    const executor = ctx.executor;
    const root = resolvePath(executor, ctx.workspaceRoot);
    const t3 = await t3Program(executor);
    // Captured, not absent, so the plan still knows about t3 for the workspaces it clones.
    if (!(await isDir(executor, root))) {
      return {
        status: 'captured',
        summary: `${tilde(ctx.home, root)} does not exist`,
        data: { root: tilde(ctx.home, root), t3, workspaces: [] },
      };
    }
    const found = [];
    for (const name of await entries(executor, root)) {
      const dir = childPath(root, name);
      if (!(await isDir(executor, dir))) {
        continue;
      }
      try {
        // A clone is the top of a work tree, as `workspace.clone` reads it; any other folder is
        // not one, whatever `.git` is in it.
        // Git runs only where a `.git` entry is: a folder for a clone, a file for a linked work tree.
        const hasDotGit = (await executor.stat(childPath(dir, '.git'))) !== null;
        const top = hasDotGit ? await gitIn(executor, dir, topArgs) : undefined;
        const origin =
          top !== undefined && isTopOfWorkTree(top)
            ? await gitIn(executor, dir, originArgs)
            : undefined;
        found.push({
          name,
          path: tilde(ctx.home, dir),
          git:
            origin === undefined
              ? null
              : {
                  // Without the user or token an origin URL can hold (ADR-0028). None when the
                  // clone has several, which the formula refuses.
                  remote: singleOrigin(origin),
                  ...(origin?.code === 0 && originUrls(origin.stdout).length > 1
                    ? { severalOrigins: true }
                    : {}),
                  branch: await git(ctx, dir, ['branch', '--show-current']),
                },
          markers: (
            await Promise.all(
              markers.map(async (m) =>
                (await executor.stat(childPath(dir, m), { follow: true })) === null ? null : m,
              ),
            )
          ).filter((m) => m !== null),
          mise: await miseStatus(executor, dir),
          t3Project:
            t3 === null ? null : await isT3Project(ctx.run, resolvePath(executor, t3), dir),
        });
      } catch (error) {
        // One folder the account cannot read must not fail the capture of the others.
        found.push({
          name,
          path: tilde(ctx.home, dir),
          git: null,
          markers: [],
          mise: null,
          t3Project: null,
          unreadable: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const repos = found.filter((w) => w.git !== null).length;
    return {
      status: 'captured',
      summary: `${found.length} workspaces (${repos} git repos)`,
      data: { root: tilde(ctx.home, root), t3, workspaces: found },
    };
  },
};
