import { existsSync } from 'node:fs';

import { capture, captureContext } from '@handspike/engine/capture/run.js';
import { backupDirFor } from '@handspike/engine/executor/backup.js';
import { resolvePath } from '@handspike/engine/executor/executor.js';
import { localExecutor } from '@handspike/engine/executor/local.js';
import { childPath } from '@handspike/engine/executor/path.js';
import { loadFleet, locateRepo } from '@handspike/engine/fleet/repo.js';
import { targetHost } from '@handspike/engine/fleet/target.js';
import type { OperationResult } from '@handspike/engine/formula/formula.js';
import { describeOperation, runOperations } from '@handspike/engine/formula/run.js';
import { builtInFormulas } from '@handspike/engine/formulas/index.js';
import { originArgs, singleOrigin } from '@handspike/engine/formulas/workspace.js';
import { compose } from '@handspike/engine/layers/compose.js';
import { captureScope } from '@handspike/engine/layers/root.js';
import { planRun } from '@handspike/engine/plan/run.js';
import { document, workspacesSchema } from '@handspike/engine/plan/schemas.js';
import { workspacesPlanner } from '@handspike/engine/plan/workspaces.js';
import { workspaces } from '@handspike/engine/providers/workspaces.js';
import { checkWorkspaceName } from '@handspike/engine/workspace/answers.js';
import { declareWorkspace, declaredEntry } from '@handspike/engine/workspace/entry.js';
import { ghLogin, ghProtocol, repoExists } from '@handspike/engine/workspace/github.js';
import {
  githubUrl,
  parseGithubRepo,
  resolveOwners,
  sameRepo,
  workspaceName,
} from '@handspike/engine/workspace/owners.js';
import type { ActionHandler } from '@loomcli/core';
import { confirm } from '@loomcli/prompts';

import type { addCommand } from '../commands/workspace.js';

/**
 * Adds a workspace from an existing GitHub repo (ADR-0025): declares it in base, then runs the
 * workspaces plan for it alone, which clones it, sets up mise, and adds it to T3 Code, as
 * `handspike apply` would. A folder already cloned from the repo is adopted, not cloned again.
 * Repos from owners in repositories.yaml are trusted; others need --trust.
 */
export const addWorkspace: ActionHandler<typeof addCommand> = async (context) => {
  const { args, host, options, out, signal } = context;
  const fleet = await loadFleet(locateRepo(options.repo, host.cwd));
  const { host: self } = await targetHost(fleet, undefined, host.home);
  const composed = await compose(fleet.repo, self);
  const ctx = captureContext(host, self, signal, captureScope(composed));

  const github = parseGithubRepo(args.repo);
  if (github === null) {
    return out.fatal(
      `${args.repo} is not a GitHub repo. Give its URL, https://github.com/<owner>/<repo> or git@github.com:<owner>/<repo>.git, or <owner>/<repo>.`,
    );
  }
  const full = `${github.owner}/${github.repo}`;
  const login = await ghLogin(ctx.run);
  if (!(await repoExists(ctx.run, full))) {
    return out.fatal(
      `gh cannot read ${full}. Check the URL, and that gh auth status shows an account with access to it.`,
    );
  }
  const owner = resolveOwners(composed.data).owners.find(
    (o) => o.name.toLowerCase() === github.owner.toLowerCase(),
  );
  const name = options.name ?? workspaceName(owner, github.repo, login);
  checkWorkspaceName(name);
  const trust = owner !== undefined || options.trust;

  const { root, repos } = document(composed.data, 'workspaces', workspacesSchema);
  const shown = childPath(root, name);
  const dir = resolvePath(host, shown);
  const url = githubUrl(github.owner, github.repo, await ghProtocol(ctx.run));
  const entry = await declaredEntry(fleet.repo, name);
  if (entry !== undefined && entry.remote !== null && !sameRepo(entry.remote, url)) {
    return out.fatal(
      `${name} is already declared in layers/base/workspaces.yaml with remote ${entry.remote}. Pick another name with --name.`,
    );
  }
  if (entry === undefined && repos.some((r) => r.name === name)) {
    return out.fatal(
      `${name} is declared in a layer other than base. Workspaces are declared in base; move it there, or pick another name with --name.`,
    );
  }
  let origin: string | null = null;
  if (existsSync(dir)) {
    const got = existsSync(childPath(dir, '.git'))
      ? await ctx.run('git', ['-C', dir, ...originArgs])
      : undefined;
    // Declared without the user or token an origin URL can hold, which the plan leaves out too.
    origin = singleOrigin(got);
    if (origin === null || !sameRepo(origin, url)) {
      return out.fatal(
        `${shown} ${origin === null ? 'already exists with no origin' : `has origin ${origin}`}, not ${url}. handspike leaves it to you; pick another name with --name.`,
      );
    }
  }
  // An existing clone keeps its origin as written, so the plan does not report it as changed.
  const remote = origin ?? entry?.remote ?? url;
  const declaring = entry?.remote !== remote;

  const wanted = {
    name,
    remote,
    trust,
    t3: true,
    ...(options.branch === undefined ? {} : { branch: options.branch }),
  };
  const planned =
    entry === undefined
      ? [...repos, wanted]
      : repos.map((r) => (r.name === name ? { ...r, remote } : r));
  const observations = new Map((await capture([workspaces], ctx)).map((o) => [o.provider, o]));
  const changes = await workspacesPlanner.plan(
    { ...composed, data: { ...composed.data, workspaces: { root, repos: planned } } },
    observations,
    host.home,
  );
  const ops = planRun(
    changes.filter((c) => c.item === shown || c.item.startsWith(`${shown} (`)),
    [workspacesPlanner.provider],
  );
  if (!declaring && ops.length === 0) {
    await out.info(`${shown} is already added.`);
    return out.results([]);
  }

  const declare = `declare ${name} in layers/base/workspaces.yaml with remote ${remote}${trust ? '' : ', untrusted'}`;
  const described = ops.map((op) => describeOperation(builtInFormulas, op));
  const lines = [...(declaring ? [declare] : []), ...described].map(
    (line, i) => `${i + 1}. ${line}`,
  );
  await out.info(`Adding ${full} as ${shown}. This runs, in order:\n${lines.join('\n')}`);
  if (!trust) {
    await out.info(
      `${github.owner} is not an owner in repositories.yaml, so handspike does not trust its mise config. Pass --trust to trust it.`,
    );
  }
  const go = await confirm(context, {
    message: `Add workspace ${name}?`,
    default: false,
    option: 'yes',
  });
  if (!go) {
    await out.info('Nothing was changed.');
    return out.results([]);
  }

  const results: OperationResult[] = [];
  if (declaring) {
    await declareWorkspace(fleet.repo, name, remote, { branch: options.branch, trust });
    results.push({ id: `declare:${name}`, operation: declare, status: 'completed', detail: '' });
  }
  results.push(
    ...(await runOperations(
      {
        executor: localExecutor(host, signal),
        formulas: builtInFormulas,
        backupDir: backupDirFor(host.home, new Date()),
        secrets: [],
        starting: (_id, description) => out.info(`→ ${description}`),
      },
      ops,
    )),
  );
  await out.results(results);
  const failed = results.filter((r) => r.status === 'failed').length;
  const skipped = results.filter((r) => r.status === 'skipped').length;
  if (failed > 0) {
    return out.fatal(
      `${failed} operations failed${skipped > 0 ? `, and ${skipped} that need them were skipped` : ''}; see the table for why. Fix the cause and run the same command again; it continues from there.`,
    );
  }
  await out.success(
    `Added ${shown}.${declaring ? ' layers/base/workspaces.yaml now declares it; commit that change in the handspike repo.' : ''}`,
  );
};
