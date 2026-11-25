import { FatalError } from '@loomcli/core';

import { sameRepo } from './owners.js';
import type { Template } from './templates.js';

/** A workspace to create, with every answer resolved. */
export type NewWorkspace = {
  name: string;
  /** Absolute path of the workspace folder. */
  dir: string;
  /** The GitHub repo to create, or null for owner `none`. */
  github: {
    owner: string;
    repo: string;
    /** The remote to set as origin and record in workspaces.yaml. */
    url: string;
    /** The owner is the gh user, not an org: no custom properties, no internal visibility. */
    isUser: boolean;
    visibility: string;
    description: string;
    properties: Record<string, string>;
  } | null;
  /** Absolute path of the t3 CLI, or null when this host has none and no T3 Code project is added. */
  t3: string | null;
  /** Copier templates to render, in order: `common`, then the stack template. */
  templates: Template[];
  /** `name[@version]` for each tool to add with `mise use`. */
  tools: string[];
  /** Everything passed to Copier as data: the values handspike knows and each `--answer`. */
  data: Record<string, string>;
};

/** What is already in place, so a rerun skips finished steps. */
export type Observed = {
  dir: boolean;
  git: boolean;
  /** The repo has a HEAD commit. */
  commit: boolean;
  origin: string | null;
  /** The current branch tracks an upstream, so it has been pushed. */
  upstream: boolean;
  /** The entry in layers/base/workspaces.yaml, if any. */
  entry: { remote: string | null } | undefined;
  githubRepo: boolean;
  t3Project: boolean;
  /** Templates whose answers file is in the workspace. */
  rendered: string[];
  /** Tools the workspace's mise.toml already lists. */
  tools: string[];
  /** Whether mise trusts the workspace's config and has every tool it asks for; null when it has no mise config. */
  miseReady: boolean | null;
};

export const stepIds = [
  'create-folder',
  'git-init',
  'render-template',
  'add-tools',
  'mise-setup',
  'first-commit',
  'declare',
  'create-repo',
  'set-origin',
  'push',
  'record-remote',
  't3-project',
] as const;
export type StepId = (typeof stepIds)[number];

export type Step = {
  id: StepId;
  description: string;
  done: boolean;
  /** For render-template: which template. */
  template?: Template;
};

const toolName = (tool: string): string => tool.split('@')[0] ?? tool;

/** Something already in place that handspike did not create, so it will not take it over. */
// oxlint-disable-next-line unicorn/custom-error-definition -- keeps the name Loom gives it
export class WorkspaceConflictError extends FatalError {}

/**
 * The steps that create a workspace, local first and GitHub last (ADR-0025), each marked done when
 * the observed state already has it. Throws when the state holds something handspike did not create.
 */
export function planSteps(ws: NewWorkspace, seen: Observed): Step[] {
  const remote = ws.github?.url ?? null;
  if (
    seen.entry !== undefined &&
    seen.entry.remote !== null &&
    (remote === null || !sameRepo(seen.entry.remote, remote))
  ) {
    throw new WorkspaceConflictError(
      `${ws.name} is already declared in layers/base/workspaces.yaml with remote ${seen.entry.remote}.`,
    );
  }
  const pendingTools = ws.tools.filter((t) => !seen.tools.includes(toolName(t)));
  // With no mise config yet, a pending render or tool may still write one.
  const settled =
    ws.templates.every((t) => seen.rendered.includes(t.name)) && pendingTools.length === 0;
  const miseDone = seen.miseReady === true || (seen.miseReady === null && settled);
  const steps: Step[] = [
    { id: 'create-folder', description: `create ${ws.dir}`, done: seen.dir },
    // Before rendering, so template tasks can install git hooks.
    { id: 'git-init', description: 'git init', done: seen.git },
    ...ws.templates.map((template) => ({
      id: 'render-template' as const,
      description: `render the ${template.name} template`,
      done: seen.rendered.includes(template.name),
      template,
    })),
    ...(ws.tools.length === 0
      ? []
      : [
          {
            id: 'add-tools' as const,
            description: `mise use ${ws.tools.join(' ')}`,
            done: pendingTools.length === 0,
          },
        ]),
    // Templates and tools write mise.toml; trusting and installing it follows ADR-0022.
    ...(ws.templates.length === 0 && ws.tools.length === 0
      ? []
      : [
          {
            id: 'mise-setup' as const,
            description: 'mise trust and install, if the workspace has a mise config',
            done: miseDone,
          },
        ]),
    { id: 'first-commit', description: 'commit every file as the first commit', done: seen.commit },
    {
      id: 'declare',
      description: `declare ${ws.name} in layers/base/workspaces.yaml`,
      done: seen.entry !== undefined,
    },
  ];
  // Last, so T3 Code reads the workspace's remote when it adds the project.
  const t3: Step[] =
    ws.t3 === null
      ? []
      : [
          {
            id: 't3-project',
            description: `add ${ws.dir} to T3 Code as ${ws.name}`,
            done: seen.t3Project,
          },
        ];
  if (ws.github === null || remote === null) {
    return [...steps, ...t3];
  }

  const full = `${ws.github.owner}/${ws.github.repo}`;
  const ours = sameRepo(seen.origin, remote);
  if (seen.origin !== null && !ours) {
    throw new WorkspaceConflictError(
      `${ws.dir} has origin ${seen.origin}, not ${remote}. handspike leaves remotes to you.`,
    );
  }
  if (seen.githubRepo && !ours) {
    throw new WorkspaceConflictError(
      `${full} already exists on GitHub and is not this workspace's origin. Pick another name, or, if handspike created it, run git -C ${ws.dir} remote add origin ${remote} and try again.`,
    );
  }
  const properties = Object.entries(ws.github.properties).map(([k, v]) => `${k}=${v}`);
  const detail = [ws.github.visibility, ...properties].join(', ');
  return [
    ...steps,
    {
      id: 'create-repo',
      description: `create ${full} on GitHub (${detail})`,
      done: seen.githubRepo,
    },
    { id: 'set-origin', description: `set origin to ${remote}`, done: ours },
    { id: 'push', description: 'push to origin', done: seen.upstream },
    {
      id: 'record-remote',
      description: `record ${remote} in layers/base/workspaces.yaml`,
      done: sameRepo(seen.entry?.remote ?? null, remote),
    },
    ...t3,
  ];
}
