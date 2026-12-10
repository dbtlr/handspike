import { withoutUserInfo } from '../capture/redact.js';
import { childPath } from '../executor/path.js';
import { operation } from '../formula/formula.js';
import { installerTool } from '../formulas/installer.js';
import { miseDirTools, miseTrust } from '../formulas/mise-dir.js';
import { t3Project } from '../formulas/t3.js';
import { workspaceClone } from '../formulas/workspace.js';
import { misePlanner } from './mise.js';
import { document, workspacesSchema } from './schemas.js';
import { inCapturedForm, observed } from './types.js';
import type { Change, Planner } from './types.js';

type Workspace = {
  name: string;
  git: { remote: string | null; branch: string | null; severalOrigins?: boolean } | null;
  mise: { trusted: boolean | null; missing: string[] } | null;
  /** Null when the host has no t3 CLI, or t3 could not say. */
  t3Project?: boolean | null;
  /** Why the capture could not read the folder, when it could not. */
  unreadable?: string;
};

/**
 * The operation that installs mise itself, which trusting a folder's mise config needs. The mise
 * planner plans it; this planner adds it too when mise is absent, so it is in the run either way.
 */
const miseInstall = operation(installerTool, { tool: 'mise' });

export const workspacesPlanner: Planner = {
  provider: 'workspaces',
  async plan(composed, observations, home) {
    const { root, repos } = document(composed.data, 'workspaces', workspacesSchema);
    const current = observed<{ root: string; t3?: string | null; workspaces: Workspace[] }>(
      observations,
      'workspaces',
    );
    const t3 = current?.t3 ?? null;
    const found = new Map((current?.workspaces ?? []).map((w) => [w.name, w]));
    // mise is installed unless its provider found it absent, as the mise planner reads it. A run
    // that did not capture mise, such as `workspace add`, takes it as there.
    const miseAbsent = observations.get('mise')?.status === 'absent';
    const miseId = miseInstall.id;
    const changes: Change[] = [];
    let installsMise = false;
    for (const repo of repos) {
      const here = found.get(repo.name);
      const dir = childPath(root, repo.name);
      // Every folder planned past the remote check below is one handspike clones now or an
      // existing clone of the declared remote, so what it sets up there requires the clone.
      const clone =
        repo.remote === null
          ? null
          : operation(workspaceClone, { dir, remote: repo.remote, branch: repo.branch ?? null });
      const cloneRequires = clone === null ? [] : [clone.id];
      const cloneHolds = clone !== null && here !== undefined ? [clone.id] : [];
      const trustOp = operation(miseTrust, { dir }, [...cloneRequires, miseId]);
      const toolsOp = operation(miseDirTools, { dir }, [trustOp.id]);
      // Trusting a folder needs mise: when its provider found it absent, the run installs it once.
      const trustChange = (
        action: 'install' | 'update',
        detail: string,
        satisfied: readonly string[],
      ): Change[] => [
        ...(miseAbsent && !installsMise
          ? [
              {
                provider: 'workspaces',
                action: 'install' as const,
                item: 'mise',
                detail: 'standalone, so the workspaces can trust their mise config',
                op: miseInstall,
              },
            ]
          : []),
        {
          provider: 'workspaces',
          action,
          item: `${dir} (mise)`,
          detail,
          op: trustOp,
          satisfied: miseAbsent ? satisfied : [...satisfied, miseId],
          plannedBy: { [miseId]: misePlanner.provider },
        },
      ];
      const toolsChange = (detail: string, trustHolds: boolean): Change => ({
        provider: 'workspaces',
        action: 'install',
        item: `${dir} (mise)`,
        detail,
        op: toolsOp,
        satisfied: trustHolds ? [trustOp.id] : [],
      });
      const addToT3: Change | null =
        t3 === null || !repo.t3
          ? null
          : {
              provider: 'workspaces',
              action: 'install',
              item: `${dir} (t3)`,
              detail: `add to T3 Code as ${repo.name}`,
              op: operation(t3Project, { dir, title: repo.name }, cloneRequires),
              satisfied: cloneHolds,
            };
      if (here === undefined) {
        if (clone === null) {
          changes.push({
            provider: 'workspaces',
            action: 'missing',
            item: dir,
            detail: 'no remote declared, so it cannot be cloned',
          });
          continue;
        }
        changes.push({
          provider: 'workspaces',
          action: 'install',
          item: dir,
          detail: `git clone ${withoutUserInfo(repo.remote ?? '')}${repo.trust ? ', then mise trust and install if it has a mise config' : ''}`,
          op: clone,
        });
        if (repo.trust) {
          const trust = trustChange('install', 'trust its mise config, if it has one', []);
          installsMise ||= trust.length > 1;
          changes.push(...trust, toolsChange('install the tools its mise config asks for', false));
        }
        if (addToT3 !== null) {
          changes.push(addToT3);
        }
        continue;
      }
      // A folder the capture could not read is not known to be a clone, so nothing is planned for it.
      if (here.unreadable !== undefined) {
        changes.push({
          provider: 'workspaces',
          action: 'update',
          item: dir,
          detail: `could not be read (${here.unreadable}); handspike leaves it to you`,
        });
        continue;
      }
      // A folder that is not a clone of the declared remote is the owner's: it is reported, and
      // handspike neither trusts its mise config, installs its tools, nor adds it to T3 Code
      // (ADR-0022).
      // State saved before capture left the user or token out of an origin still holds it. Capture
      // records the origin in the `~/` form, so the declared remote is compared in it (ADR-0039).
      const declared = repo.remote === null ? null : withoutUserInfo(repo.remote);
      const origin = here.git?.remote == null ? null : withoutUserInfo(here.git.remote);
      if (declared !== null && origin !== inCapturedForm(declared, home)) {
        changes.push({
          provider: 'workspaces',
          action: 'update',
          item: dir,
          detail: `${here.git === null ? 'not the top of a git work tree' : here.git.severalOrigins === true ? 'several origin URLs' : `origin is ${origin ?? 'unset'}`}, declared ${declared}; handspike leaves remotes to you`,
        });
        continue;
      }
      if (here.t3Project === false && addToT3 !== null) {
        changes.push(addToT3);
      }
      if (here.mise === null) {
        continue;
      }
      const trusting = here.mise.trusted !== true && repo.trust;
      if (trusting) {
        const trust = trustChange('update', 'trust its mise config', cloneHolds);
        installsMise ||= trust.length > 1;
        changes.push(...trust);
      }
      if (here.mise.missing.length > 0 && (here.mise.trusted === true || repo.trust)) {
        changes.push(toolsChange(here.mise.missing.join(', '), !trusting));
      }
    }
    const declared = new Set(repos.map((r) => r.name));
    for (const [name, w] of found) {
      if (!declared.has(name)) {
        changes.push({
          provider: 'workspaces',
          action: 'unmanaged',
          item: childPath(root, name),
          detail:
            w.unreadable !== undefined
              ? 'could not be read'
              : w.git?.remote == null
                ? w.git === null
                  ? 'not a git repo'
                  : 'no remote'
                : withoutUserInfo(w.git.remote),
        });
      }
    }
    return changes;
  },
};
