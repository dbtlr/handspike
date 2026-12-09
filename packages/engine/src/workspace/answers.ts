import { FatalError } from '@loomcli/core';

import { resolvePath } from '../executor/executor.js';
import { createLocalExecutor } from '../executor/local.js';
import { childPath } from '../executor/path.js';
import { visibilities } from '../plan/schemas.js';
import { ghLogin, ghProtocol, propertySchema } from './github.js';
import type { PropertySchema, Run } from './github.js';
import { githubUrl, noOwner, repoName, resolveOwners } from './owners.js';
import type { NewWorkspace } from './steps.js';
import { t3Program } from './t3.js';
import { resolveTemplates, templateQuestions } from './templates.js';
import type { Template } from './templates.js';

/** The answers given as arguments and flags. */
export type Given = {
  name?: string | undefined;
  owner?: string | undefined;
  description?: string | undefined;
  visibility?: string | undefined;
  /** `key=value` for each repo custom property. */
  property: readonly string[];
  /** The stack template; absent renders only `common`. */
  template?: string | undefined;
  /** `key=value` for each template question. */
  answer: readonly string[];
  /** `name[@version]` for each tool added with `mise use`. */
  tool: readonly string[];
};

/** One question `handspike workspace new` asks, and the flag that answers it (ADR-0025). */
export type Question = {
  name: string;
  /** How to pass the answer: `<name>` is the positional argument. */
  flag: string;
  type: 'string' | 'choice' | 'boolean';
  required: boolean;
  default?: string;
  choices?: string[];
  help: string;
  /** For a template question: the template that asks it. */
  template?: string | undefined;
  /** For a template question: Copier's condition on earlier answers, as written. */
  when?: string;
};

export type Resolved = {
  owner: string;
  /** `owner/repo`, with `{name}` standing in when no name was given; null for owner none. */
  repo: string | null;
  /** Home-relative folder, with `{name}` standing in when no name was given. */
  dir: string;
  questions: Question[];
  /** Every answer resolved, or null when the name is still missing. */
  workspace: NewWorkspace | null;
};

export type ResolveContext = {
  /** The handspike repository, where template sources resolve. */
  repo: string;
  /** Composed layer data for this machine. */
  data: Record<string, unknown>;
  /** The workspace root as declared: `~/workspaces`. */
  root: string;
  home: string;
  run: Run;
};

const validName = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Throws unless the name works as a workspace folder name. */
export function checkWorkspaceName(name: string): void {
  if (!validName.test(name)) {
    throw new FatalError(
      `"${name}" is not a workspace name: use letters, digits, dots, dashes, and underscores, starting with a letter or digit.`,
    );
  }
}

function propertyQuestion(p: PropertySchema, value: string | undefined): Question {
  const boolean = p.type === 'true_false';
  return {
    name: `property.${p.name}`,
    flag: `--property ${p.name}=<value>`,
    type: boolean ? 'boolean' : p.allowed !== null ? 'choice' : 'string',
    required: p.required,
    ...(value === undefined ? {} : { default: value }),
    ...(boolean
      ? { choices: ['true', 'false'] }
      : p.allowed !== null
        ? { choices: p.allowed }
        : {}),
    help: p.description,
  };
}

function parseProperties(
  flags: readonly string[],
  schema: PropertySchema[],
  owner: string,
): Record<string, string> {
  const parsed: Record<string, string> = {};
  for (const flag of flags) {
    const at = flag.indexOf('=');
    const key = at === -1 ? flag : flag.slice(0, at);
    const value = at === -1 ? '' : flag.slice(at + 1);
    const property = schema.find((p) => p.name === key);
    if (property === undefined) {
      throw new FatalError(
        `${owner} has no repo property "${key}". Its properties: ${schema.map((p) => p.name).join(', ') || 'none'}.`,
      );
    }
    const allowed = property.type === 'true_false' ? ['true', 'false'] : property.allowed;
    if (at === -1 || (allowed !== null && !allowed.includes(value))) {
      throw new FatalError(
        `--property ${key} takes ${allowed === null ? 'a value' : `one of ${allowed.join(', ')}`}, as ${key}=<value>.`,
      );
    }
    parsed[key] = value;
  }
  return parsed;
}

/** Picks the templates to render, `common` first, and checks each `--answer` against their questions. */
async function resolveTemplating(
  given: Given,
  ctx: ResolveContext,
): Promise<{ templates: Template[]; questions: Question[]; answers: Record<string, string> }> {
  const { common, stacks } = resolveTemplates(ctx.data, ctx.repo);
  const stack =
    given.template === undefined ? undefined : stacks.find((t) => t.name === given.template);
  if (given.template !== undefined && stack === undefined) {
    throw new FatalError(
      `"${given.template}" is not a template this host declares. Templates: ${stacks.map((t) => t.name).join(', ') || 'none'}. Add one in a layer's templates.yaml.`,
    );
  }
  const templates = [common, stack].filter((t): t is Template => t !== null && t !== undefined);
  const asked = (await Promise.all(templates.map(templateQuestions))).flat();
  const questions: Question[] = [];
  if (stacks.length > 0) {
    questions.push({
      name: 'template',
      flag: '--template',
      type: 'choice',
      required: false,
      choices: stacks.map((t) => t.name),
      help: `The stack template, rendered after common. Omit it for none. ${stacks.map((t) => `${t.name}: ${t.description}`).join('; ')}.`,
    });
  }
  questions.push(
    ...asked.map(({ name, ...q }) => ({
      name: `answer.${name}`,
      flag: `--answer ${name}=<value>`,
      ...q,
    })),
  );
  questions.push({
    name: 'tool',
    flag: '--tool <name>[@version]',
    type: 'string',
    required: false,
    help: 'A tool to add to the workspace mise.toml with mise use. Repeat for several.',
  });
  const answers: Record<string, string> = {};
  for (const flag of given.answer) {
    const at = flag.indexOf('=');
    const key = at === -1 ? flag : flag.slice(0, at);
    if (at === -1 || !asked.some((q) => q.name === key)) {
      throw new FatalError(
        `--answer takes key=value for a template question. ${templates.map((t) => t.name).join(' and ')} ask: ${asked.map((q) => q.name).join(', ') || 'nothing'}.`,
      );
    }
    answers[key] = flag.slice(at + 1);
  }
  return { templates, questions, answers };
}

/**
 * Resolves every answer from the flags given, the owner config, and GitHub, and lists the
 * questions for the choices made so far. Owner and visibility questions follow the owner chosen.
 */
export async function resolveAnswers(given: Given, ctx: ResolveContext): Promise<Resolved> {
  if (given.name !== undefined) {
    checkWorkspaceName(given.name);
  }
  const owners = resolveOwners(ctx.data);
  const owner = given.owner ?? owners.default;
  if (!owners.choices.includes(owner)) {
    throw new FatalError(
      `"${owner}" is not an owner this host declares. Owners: ${owners.choices.join(', ')}. Add one in a layer's repositories.yaml.`,
    );
  }
  const name = given.name ?? '{name}';
  const dir = childPath(ctx.root, name);
  const questions: Question[] = [
    {
      name: 'name',
      flag: '<name>',
      type: 'string',
      required: true,
      help: `The workspace and app name; the folder is ${ctx.root}/<name>.`,
    },
    {
      name: 'owner',
      flag: '--owner',
      type: 'choice',
      required: true,
      default: owners.default,
      choices: owners.choices,
      help: 'The GitHub owner of the repo, or none for no GitHub repo.',
    },
    {
      name: 'description',
      flag: '--description',
      type: 'string',
      required: false,
      help: 'One line saying what the app is.',
    },
  ];
  const templating = await resolveTemplating(given, ctx);
  const local = (
    github: NewWorkspace['github'],
    repoFull: string,
  ): Omit<NewWorkspace, 'name' | 'dir'> => ({
    github,
    t3,
    templates: templating.templates,
    tools: [...given.tool],
    data: {
      ...templating.answers,
      name,
      description: given.description ?? '',
      owner,
      repo: repoFull,
    },
  });
  const program = await t3Program(createLocalExecutor(ctx.home, ctx.run));
  const t3 = program === null ? null : resolvePath(ctx, program);
  const absoluteDir =
    given.name === undefined ? null : resolvePath(ctx, childPath(ctx.root, given.name));
  if (owner === noOwner) {
    if (given.visibility !== undefined || given.property.length > 0) {
      throw new FatalError(
        'Owner none creates no GitHub repo, so it takes no --visibility or --property.',
      );
    }
    questions.push(...templating.questions);
    return {
      owner,
      repo: null,
      dir,
      questions,
      workspace: absoluteDir === null ? null : { name, dir: absoluteDir, ...local(null, '') },
    };
  }

  const config = owners.owners.find((o) => o.name === owner);
  if (config === undefined) {
    throw new FatalError(`Owner ${owner} has no entry in repositories.yaml.`);
  }
  const login = await ghLogin(ctx.run);
  const isUser = login.toLowerCase() === owner.toLowerCase();
  const allowedVisibility = isUser
    ? visibilities.filter((v) => v !== 'internal')
    : [...visibilities];
  const visibility = given.visibility ?? config.visibility;
  if (!allowedVisibility.includes(visibility as never)) {
    throw new FatalError(
      `${owner} takes visibility ${allowedVisibility.join(' or ')}, not ${visibility}.`,
    );
  }
  questions.push({
    name: 'visibility',
    flag: '--visibility',
    type: 'choice',
    required: true,
    default: config.visibility,
    choices: allowedVisibility,
    help: 'Who can see the GitHub repo.',
  });

  const schema = isUser ? [] : await propertySchema(ctx.run, owner);
  const flagged = parseProperties(given.property, schema, owner);
  const properties: Record<string, string> = {};
  for (const p of schema) {
    const configured = config.properties[p.name];
    const fallback = configured === undefined ? (p.default ?? undefined) : String(configured);
    questions.push(propertyQuestion(p, fallback));
    const value = flagged[p.name] ?? fallback;
    if (value !== undefined) {
      properties[p.name] = value;
    }
  }

  questions.push(...templating.questions);
  const repo = repoName(config, name, login);
  if (absoluteDir === null) {
    return { owner, repo: `${owner}/${repo}`, dir, questions, workspace: null };
  }
  const url = githubUrl(owner, repo, await ghProtocol(ctx.run));
  return {
    owner,
    repo: `${owner}/${repo}`,
    dir,
    questions,
    workspace: {
      name,
      dir: absoluteDir,
      ...local(
        { owner, repo, url, isUser, visibility, description: given.description ?? '', properties },
        `${owner}/${repo}`,
      ),
    },
  };
}
