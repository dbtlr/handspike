import { z } from 'zod';

import { homeRelative } from '../capture/home.js';
import { withoutUserInfo, withoutUserInfoOf } from '../capture/redact.js';
import { resolvePath } from '../executor/executor.js';
import type { Executor, RunResult } from '../executor/executor.js';
import { errorLines } from '../executor/output.js';
import type { Drift, Formula, FormulaContext, Probed } from '../formula/formula.js';

const cloneInputs = z.strictObject({
  /** The folder the clone is, home-relative as `~/…` or absolute. */
  dir: z.string().min(1),
  /** What `origin` is, as git stores it: `remote.origin.url`, before any `insteadOf` rewrite. */
  remote: z.string().min(1),
  /** Checked out when cloning; an existing clone's branch is never read or switched (ADR-0022). */
  branch: z.string().min(1).nullable(),
});

export type CloneInputs = z.infer<typeof cloneInputs>;

/** What the probe found: whether the folder is a clone of the remote, or nothing is there yet. */
export type CloneFound = { cloned: boolean };

/**
 * Runs `git -C <dir> <args>` from the home folder, so the account's own repositories never matter;
 * undefined when git is not installed. The workspaces capture reads a folder with it too, so the
 * plan and the run agree on what a clone is.
 */
export const gitIn = (
  executor: Pick<Executor, 'run' | 'home'>,
  dir: string,
  args: string[],
): Promise<RunResult | undefined> =>
  executor.run('git', ['-C', dir, ...args], { cwd: executor.home });

/** The arguments that tell the top of a work tree from anything else git can read in a folder. */
export const topArgs = ['rev-parse', '--is-inside-work-tree', '--show-cdup'];

/**
 * Whether `topArgs` found the top of a work tree: git prints `true` and an empty line there; below
 * the top, `true` and `../`; in a `.git` folder or a bare repository, `false`.
 */
export function isTopOfWorkTree(top: RunResult): boolean {
  const [inside, cdup = ''] = top.stdout.split('\n');
  return top.code === 0 && inside === 'true' && cdup === '';
}

/**
 * The URL as stored, which is what `git clone` was given; `git remote get-url` rewrites it with
 * `url.<base>.insteadOf`. Read from the repository's own config (`--local`), so an origin in the
 * account's global config does not make a work tree with none look like a clone, and with the
 * files that config includes (`--includes`), which git leaves out when one file is named. Every
 * value is read (`--get-all`): git fetches from the first of several, and `--get` gives the last.
 * Each value ends with a NUL (`--null`), so one that holds a line break is still one value.
 */
export const originArgs = [
  'config',
  '--local',
  '--includes',
  '--null',
  '--get-all',
  'remote.origin.url',
];

/** The origin URLs in what `originArgs` printed, each without the user or token it can hold. */
export const originUrls = (stdout: string): string[] =>
  // `git config --null` ends each value with a NUL, so only the final one goes; a value keeps
  // its own spaces, because a path may end in one.
  (stdout.endsWith('\0') ? stdout.slice(0, -1) : stdout)
    .split('\0')
    .filter((value) => value !== '')
    .map(withoutUserInfo);

/** The one origin URL of a clone, or null when `originArgs` found none or several. */
export function singleOrigin(origin: RunResult | undefined): string | null {
  const urls = origin?.code === 0 ? originUrls(origin.stdout) : [];
  return urls.length === 1 ? urls[0]! : null;
}

/**
 * True when two origin URLs name one remote. A user or token before the host of an `http` or
 * `https` URL is how the account signs in, not part of which repository it is.
 */
export const sameOrigin = (a: string, b: string): boolean =>
  withoutUserInfo(a) === withoutUserInfo(b);

/** `gitIn` for a formula, which fails when git is not installed. */
async function gitOrFail(ctx: FormulaContext, dir: string, args: string[]) {
  const result = await gitIn(ctx.executor, dir, args);
  if (result === undefined) {
    throw new Error('git is not installed');
  }
  return result;
}

/**
 * One workspace: a folder that is the top of a git work tree whose `origin` is the declared remote
 * (ADR-0022). Nothing at the folder is cloned into it. A folder that is a work tree of another
 * remote, the `.git` folder or a folder below the top of a work tree, one with no origin, one that
 * is not a work tree at all, and anything but a folder are shapes it does not know: it fails with
 * what it found and leaves them as they are, because handspike never switches, rewrites, or pulls an
 * existing clone. The branch is used only to clone. A link to a folder is followed, as the
 * workspaces provider followed it.
 */
export const workspaceClone: Formula<CloneInputs, CloneFound> = {
  name: 'workspace.clone',
  version: 3,
  privilege: 'user',
  inputs: cloneInputs,
  subject: (inputs) => inputs.dir,
  describe: (inputs) =>
    `git clone ${inputs.branch === null ? '' : `-b ${inputs.branch} `}${withoutUserInfo(inputs.remote)} ${inputs.dir}`,
  async probe(ctx, inputs): Promise<Probed<CloneFound>> {
    const dir = resolvePath(ctx.executor, inputs.dir);
    const at = await ctx.executor.stat(dir, { follow: true });
    if (at === null) {
      return { known: true, found: { cloned: false } };
    }
    if (at.type !== 'directory') {
      return {
        known: false,
        reason: `${inputs.dir}: a ${at.type} is there, not a folder to clone into`,
        findings: { dir, type: at.type },
      };
    }
    const top = await gitOrFail(ctx, dir, topArgs);
    if (!isTopOfWorkTree(top)) {
      return {
        known: false,
        reason:
          top.code !== 0
            ? `${inputs.dir} is a folder that git does not read as a work tree: ${errorLines(top)}`
            : `${inputs.dir} is not the top of a work tree`,
        findings: { dir, code: top.code, stdout: top.stdout, stderr: top.stderr },
      };
    }
    const origin = await gitOrFail(ctx, dir, originArgs);
    if (origin.code !== 0) {
      return {
        known: false,
        reason: `${inputs.dir} is a work tree with no origin: ${errorLines(origin)}`,
        findings: { dir, code: origin.code, stderr: origin.stderr },
      };
    }
    const urls = originUrls(origin.stdout);
    if (urls.length !== 1) {
      return {
        known: false,
        reason:
          urls.length === 0
            ? `${inputs.dir} is a work tree with no origin`
            : `${inputs.dir} is a work tree with several origin URLs, and git fetches from the first: ${urls.join(', ')}`,
        findings: { dir, origins: urls },
      };
    }
    // Shown and recorded without the user or token an origin URL can hold.
    const actual = urls[0]!;
    const declared = withoutUserInfo(inputs.remote);
    // Both are compared in the captured `~/` form (ADR-0039), as the planner compares them.
    const { home } = ctx.executor;
    if (homeRelative(actual, home) !== homeRelative(declared, home)) {
      return {
        known: false,
        reason: `${inputs.dir} is a work tree of ${actual}, not ${declared}; handspike leaves it to you`,
        findings: { dir, origin: actual, declared },
      };
    }
    return { known: true, found: { cloned: true } };
  },
  check: (_inputs, found) => found.cloned,
  // The remote without the user or token it can hold, which the probe leaves out too; the branch
  // is used only to clone, so it is not kept.
  drift: {
    recorded: cloneInputs,
    record: (inputs) => ({ dir: inputs.dir, remote: withoutUserInfo(inputs.remote), branch: null }),
    probe: (ctx, recorded) => workspaceClone.probe(ctx, recorded),
    holds: (recorded, found, home) => workspaceClone.check(recorded, found, home),
  } satisfies Drift<CloneInputs, CloneFound, CloneInputs>,
  async apply(ctx, inputs) {
    const dir = resolvePath(ctx.executor, inputs.dir);
    // The remote is named `origin`, which is what the probe reads, whatever
    // `clone.defaultRemoteName` the account has.
    const args = [
      'clone',
      '--origin',
      'origin',
      ...(inputs.branch === null ? [] : ['--branch', inputs.branch]),
    ];
    // `--` keeps a remote that starts with `-` from reading as an option.
    const result = await ctx.executor.run('git', [...args, '--', inputs.remote, dir], {
      cwd: ctx.executor.home,
    });
    if (result === undefined) {
      return { ok: false, detail: 'git is not installed' };
    }
    return result.code === 0
      ? { ok: true, detail: `cloned ${withoutUserInfo(inputs.remote)}` }
      : {
          ok: false,
          detail: `git clone ${withoutUserInfo(inputs.remote)}: ${withoutUserInfoOf(inputs.remote, errorLines(result))}`,
        };
  },
};
