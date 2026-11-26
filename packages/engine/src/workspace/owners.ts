import type { z } from 'zod';

import { document, repositoriesSchema } from '../plan/schemas.js';

export type Owner = z.output<typeof repositoriesSchema>['owners'][number];

/** The owner that creates no GitHub repo. Always offered. */
export const noOwner = 'none';

/** The owners the layers declare for this host, the default one, and every choice including `none`. */
export function resolveOwners(data: Record<string, unknown>): {
  default: string;
  owners: Owner[];
  choices: string[];
} {
  const { default: chosen, owners } = document(data, 'repositories', repositoriesSchema);
  return { default: chosen ?? noOwner, owners, choices: [...owners.map((o) => o.name), noOwner] };
}

/** The repo name the owner's naming rule gives a workspace name. */
export function repoName(owner: Owner, name: string, user: string): string {
  return (owner.naming ?? '{name}').replaceAll('{user}', user).replaceAll('{name}', name);
}

/** The clone URL for a repo, in the form gh's `git_protocol` names. */
export function githubUrl(owner: string, repo: string, protocol: 'https' | 'ssh'): string {
  return protocol === 'ssh'
    ? `git@github.com:${owner}/${repo}.git`
    : `https://github.com/${owner}/${repo}.git`;
}

/** `owner/repo` for a GitHub URL in either form, or null for anything else. */
export function githubSlug(url: string): string | null {
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(
      url,
    );
  return match === null ? null : (match[1]?.toLowerCase() ?? null);
}

/** Whether two remotes name the same GitHub repo, in either URL form. */
export const sameRepo = (a: string | null, b: string): boolean =>
  a !== null && githubSlug(a) !== null && githubSlug(a) === githubSlug(b);

/** The owner and repo a GitHub URL or `owner/repo` names, with their case as given; null for anything else. */
export function parseGithubRepo(input: string): { owner: string; repo: string } | null {
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)?([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(
      input.trim(),
    );
  return match === null ? null : { owner: match[1] as string, repo: match[2] as string };
}

/**
 * The workspace name for a repo: the owner's naming rule undone, so `user-ada` under
 * `{user}-{name}` is `ada`. The repo name when the owner has no rule or the rule does not match.
 */
export function workspaceName(owner: Owner | undefined, repo: string, user: string): string {
  if (owner?.naming === undefined) {
    return repo;
  }
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  const pattern = escape(owner.naming)
    .replaceAll(escape('{user}'), escape(user))
    .replace(escape('{name}'), '(.+)');
  return new RegExp(`^${pattern}$`, 'i').exec(repo)?.[1] ?? repo;
}
