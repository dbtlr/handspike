import { FatalError } from '@loomcli/core';

import type { CaptureContext, RunResult } from '../capture/types.js';
import type { NewWorkspace } from './steps.js';

export type Run = CaptureContext['run'];

/** One repo custom property an org defines, from `gh api orgs/<org>/properties/schema`. */
export type PropertySchema = {
  name: string;
  type: 'string' | 'single_select' | 'multi_select' | 'true_false' | 'url';
  required: boolean;
  default: string | null;
  description: string;
  allowed: string[] | null;
};

async function gh(run: Run, args: string[], input?: string): Promise<RunResult> {
  const result = await run('gh', args, input === undefined ? undefined : { input });
  if (result === undefined) {
    throw new FatalError('gh is not installed. Install it, then run gh auth login.');
  }
  return result;
}

/** The gh user, which fills `{user}` in naming rules and tells a personal owner from an org. */
export async function ghLogin(run: Run): Promise<string> {
  const result = await gh(run, ['api', 'user', '--jq', '.login']);
  const login = result.stdout.trim();
  if (result.code !== 0 || login === '') {
    throw new FatalError('gh is not logged in. Run gh auth login.');
  }
  return login;
}

/** The remote form gh is set to use. */
export async function ghProtocol(run: Run): Promise<'https' | 'ssh'> {
  const result = await gh(run, ['config', 'get', 'git_protocol']);
  return result.stdout.trim() === 'ssh' ? 'ssh' : 'https';
}

type RawProperty = {
  property_name: string;
  value_type: PropertySchema['type'];
  required?: boolean;
  default_value?: string | string[] | null;
  description?: string | null;
  allowed_values?: string[] | null;
};

/** The repo custom properties an org defines. */
export async function propertySchema(run: Run, org: string): Promise<PropertySchema[]> {
  const result = await gh(run, ['api', `orgs/${org}/properties/schema`]);
  if (result.code !== 0) {
    throw new FatalError(
      `Could not read the repo properties of ${org}: ${result.stderr.trim() || `exit ${result.code}`}.`,
    );
  }
  return (JSON.parse(result.stdout || '[]') as RawProperty[]).map((p) => ({
    name: p.property_name,
    type: p.value_type,
    required: p.required === true,
    default: Array.isArray(p.default_value) ? p.default_value.join(',') : (p.default_value ?? null),
    description: p.description ?? '',
    allowed: p.allowed_values ?? null,
  }));
}

export async function repoExists(run: Run, full: string): Promise<boolean> {
  return (await gh(run, ['api', `repos/${full}`, '--silent'])).code === 0;
}

/** Creates the repo, with its custom properties set at creation for an org. */
export async function createRepo(
  run: Run,
  github: NonNullable<NewWorkspace['github']>,
): Promise<RunResult> {
  const body: Record<string, unknown> = {
    name: github.repo,
    description: github.description,
    visibility: github.visibility,
  };
  if (!github.isUser && Object.keys(github.properties).length > 0) {
    body.custom_properties = github.properties;
  }
  const path = github.isUser ? 'user/repos' : `orgs/${github.owner}/repos`;
  return gh(run, ['api', '-X', 'POST', path, '--input', '-'], JSON.stringify(body));
}
