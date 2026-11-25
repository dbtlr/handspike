import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

import { FatalError } from '@loomcli/core';
import { parse } from 'yaml';
import type { z } from 'zod';

import { document, templatesSchema } from '../plan/schemas.js';

/** A Copier template, with its source resolved to an absolute path. */
export type Template = {
  name: string;
  source: string;
  description: string;
};

/** Values handspike knows and passes to every template, so they are never template questions (ADR-0025). */
export const handspikeData = ['name', 'description', 'owner', 'repo'] as const;

type Declared = z.output<typeof templatesSchema>['templates'][number];

const resolve = (repo: string, t: Declared): Template => ({
  name: t.name,
  source: isAbsolute(t.source) ? t.source : join(repo, t.source),
  description: t.description ?? '',
});

/** The `common` template, rendered into every new workspace, and the stack templates to pick from. */
export function resolveTemplates(
  data: Record<string, unknown>,
  repo: string,
): { common: Template | null; stacks: Template[] } {
  const declared = document(data, 'templates', templatesSchema);
  return {
    common:
      declared.common === undefined ? null : resolve(repo, { name: 'common', ...declared.common }),
    stacks: declared.templates.map((t) => resolve(repo, t)),
  };
}

/** One question from a template's copier.yml, in the shape `handspike workspace questions` prints. */
export type TemplateQuestion = {
  name: string;
  template: string;
  type: 'string' | 'choice' | 'boolean';
  required: boolean;
  default?: string;
  choices?: string[];
  help: string;
  /** Copier's `when`, a Jinja expression over earlier answers, as written. */
  when?: string;
};

type CopierQuestion = {
  type?: string;
  help?: string;
  default?: unknown;
  choices?: unknown;
  when?: unknown;
};

/** The questions a template asks, read from its copier.yml. Settings (`_` keys) and the values handspike passes are skipped. */
export async function templateQuestions(template: Template): Promise<TemplateQuestion[]> {
  const file = ['copier.yml', 'copier.yaml']
    .map((f) => join(template.source, f))
    .find((f) => existsSync(f));
  if (file === undefined) {
    throw new FatalError(`Template ${template.name} has no copier.yml at ${template.source}.`);
  }
  const parsed = (parse(await readFile(file, 'utf8')) ?? {}) as Record<string, unknown>;
  const questions: TemplateQuestion[] = [];
  for (const [name, raw] of Object.entries(parsed)) {
    if (name.startsWith('_') || (handspikeData as readonly string[]).includes(name)) {
      continue;
    }
    const q: CopierQuestion =
      raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : { default: raw };
    const choices = Array.isArray(q.choices)
      ? q.choices.map(String)
      : q.choices !== null && typeof q.choices === 'object'
        ? Object.values(q.choices).map(String)
        : undefined;
    const type = q.type === 'bool' ? 'boolean' : choices !== undefined ? 'choice' : 'string';
    questions.push({
      name,
      template: template.name,
      type,
      required: q.default === undefined,
      // oxlint-disable-next-line typescript/no-base-to-string -- a YAML scalar
      ...(q.default === undefined ? {} : { default: String(q.default) }),
      ...(type === 'boolean'
        ? { choices: ['true', 'false'] }
        : choices === undefined
          ? {}
          : { choices }),
      help: q.help ?? '',
      // oxlint-disable-next-line typescript/no-base-to-string -- a YAML scalar
      ...(q.when === undefined ? {} : { when: String(q.when) }),
    });
  }
  return questions;
}

/**
 * handspike's record of the templates rendered into a workspace, one name per line. Templates write no
 * Copier answers file, so this lives in `.git`, where it is never committed (ADR-0025).
 */
const renderedFile = (dir: string): string => join(dir, '.git', 'handspike-templates');

/** The templates handspike has rendered into the workspace. */
export async function renderedTemplates(dir: string): Promise<string[]> {
  const file = renderedFile(dir);
  if (!existsSync(file)) {
    return [];
  }
  return (await readFile(file, 'utf8')).split('\n').filter((line) => line !== '');
}

/** Records a template as rendered, so a rerun skips it. */
export async function recordRendered(dir: string, template: string): Promise<void> {
  await mkdir(join(dir, '.git'), { recursive: true });
  await appendFile(renderedFile(dir), `${template}\n`);
}
