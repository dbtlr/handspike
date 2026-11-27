import { childPath } from '../executor/path.js';
import { document, workspacesSchema } from './schemas.js';
import { observed } from './types.js';
import type { Change, Planner } from './types.js';

type Workspace = {
  name: string;
  git: { remote: string | null; branch: string | null } | null;
  mise: { trusted: boolean | null; missing: string[] } | null;
  /** Null when the host has no t3 CLI, or t3 could not say. */
  t3Project?: boolean | null;
};

export const workspacesPlanner: Planner = {
  provider: 'workspaces',
  async plan(composed, observations) {
    const { root, repos } = document(composed.data, 'workspaces', workspacesSchema);
    const current = observed<{ root: string; t3?: string | null; workspaces: Workspace[] }>(
      observations,
      'workspaces',
    );
    const t3 = current?.t3 ?? null;
    const found = new Map((current?.workspaces ?? []).map((w) => [w.name, w]));
    const changes: Change[] = [];
    for (const repo of repos) {
      const here = found.get(repo.name);
      const dir = childPath(root, repo.name);
      const addToT3: Change | null =
        t3 === null || !repo.t3
          ? null
          : {
              provider: 'workspaces',
              action: 'install',
              item: `${dir} (t3)`,
              detail: `add to T3 Code as ${repo.name}`,
              op: { kind: 't3-project-add', program: t3, dir, title: repo.name },
            };
      if (here === undefined) {
        changes.push(
          repo.remote === null
            ? {
                provider: 'workspaces',
                action: 'missing',
                item: dir,
                detail: 'no remote declared, so it cannot be cloned',
              }
            : {
                provider: 'workspaces',
                action: 'install',
                item: dir,
                detail: `git clone ${repo.remote}${repo.trust ? ', then mise trust and install if it has a mise config' : ''}`,
                op: {
                  kind: 'git-clone',
                  remote: repo.remote,
                  dir,
                  branch: repo.branch ?? null,
                  trust: repo.trust,
                },
              },
        );
        if (repo.remote !== null && addToT3 !== null) {
          changes.push(addToT3);
        }
        continue;
      }
      if (repo.remote !== null && here.git?.remote !== repo.remote) {
        changes.push({
          provider: 'workspaces',
          action: 'update',
          item: dir,
          detail: `origin is ${here.git?.remote ?? 'unset'}, declared ${repo.remote}; handspike leaves remotes to you`,
        });
      }
      if (here.t3Project === false && addToT3 !== null) {
        changes.push(addToT3);
      }
      if (here.mise === null) {
        continue;
      }
      if (here.mise.trusted === false && repo.trust) {
        changes.push({
          provider: 'workspaces',
          action: 'update',
          item: `${dir} (mise)`,
          detail: 'trust its mise config',
          op: { kind: 'mise-trust', dir },
        });
      }
      if (here.mise.missing.length > 0 && (here.mise.trusted === true || repo.trust)) {
        changes.push({
          provider: 'workspaces',
          action: 'install',
          item: `${dir} (mise)`,
          detail: here.mise.missing.join(', '),
          op: { kind: 'mise-install-dir', dir },
        });
      }
    }
    const declared = new Set(repos.map((r) => r.name));
    for (const [name, w] of found) {
      if (!declared.has(name)) {
        changes.push({
          provider: 'workspaces',
          action: 'unmanaged',
          item: childPath(root, name),
          detail: w.git?.remote ?? (w.git === null ? 'not a git repo' : 'no remote'),
        });
      }
    }
    return changes;
  },
};
