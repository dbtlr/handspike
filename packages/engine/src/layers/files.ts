import { z } from 'zod';

import { childPath, declaredPath } from '../executor/path.js';
import { readSource } from '../fleet/disk.js';
import { InvalidFleetFileError } from '../fleet/repo.js';
import { requestedFileMode } from '../formulas/files.js';
import { composeValue, isMap, isTag, scopeGroups, scopedField, selectValue } from './values.js';
import type { Origin, Scoped } from './values.js';
import { substituteScalar, substituteValue } from './variables.js';
import type { Variables } from './variables.js';

export type LayerFile = { layer: string; path: string; source: string };
export type Content = { copy: LayerFile } | { data: unknown };
type FileOptions = { mode?: string | undefined; template?: boolean | undefined };
type FilePart = FileOptions & { content?: Content };
export type Declaration = FilePart | { link: string } | { state: 'absent' };
export type FileEntry =
  | { mode?: number; template?: boolean }
  | { link: string }
  | { state: 'absent' };
export type FileParts = Map<string, Scoped<Declaration>[]>;

const entrySchema = z.union([
  z
    .strictObject({ mode: z.string().optional(), template: z.boolean().optional() })
    .refine((entry) => entry.mode !== undefined || entry.template !== undefined),
  z.strictObject({ link: z.string() }),
  z.strictObject({ state: z.literal('absent') }),
]);

function fileMode(path: string, value: unknown) {
  if (typeof value !== 'string' || !/^0[0-7]{3}$/u.test(value)) {
    throw new Error(`${path} needs a quoted four-digit octal mode`);
  }
  const checked = requestedFileMode.safeParse(Number.parseInt(value, 8));
  if (!checked.success) {
    throw new Error(`${path}: ${checked.error.issues[0]?.message}`);
  }
  return checked.data;
}

function linkTarget(path: string, value: unknown) {
  if (typeof value !== 'string') {
    throw new Error(`${path} needs a link target path`);
  }
  return declaredPath(value);
}

export function fileDeclarations(value: unknown) {
  const entries = new Map<string, Declaration>();
  if (!isMap(value)) {
    throw new Error('expected a map of destinations to declarations');
  }
  for (const [key, entry] of Object.entries(value)) {
    const path = declaredPath(key);
    if (!path.startsWith('~/')) {
      throw new Error(`${key} must name an entry under ~/`);
    }
    if (entries.has(path)) {
      throw new Error(`${path} is declared twice`);
    }
    const parsed = entrySchema.safeParse(entry);
    if (!parsed.success) {
      throw new Error(
        `${path} needs a mode (quoted octal) or template flag, a link path, or state: absent`,
      );
    }
    // Reject malformed literals in any scope. Only effective values can require a variable.
    const part = parsed.data;
    if ('mode' in part && part.mode !== undefined && !part.mode.includes('${')) {
      fileMode(path, part.mode);
    }
    if ('link' in part && !part.link.includes('${')) {
      linkTarget(path, part.link);
    }
    entries.set(path, part);
  }
  return entries;
}

const isFile = (value: Declaration): value is FilePart => !('state' in value || 'link' in value);

export function addFiles(
  parts: FileParts,
  scope: string,
  entries: Map<string, Declaration>,
  sources: Map<string, Content>,
) {
  for (const [key, content] of sources) {
    const path = childPath('~', key.slice('files/'.length));
    const part = entries.get(path) ?? {};
    if (!isFile(part)) {
      throw new InvalidFleetFileError(`layers/${scope}/files.yaml`, [
        `${path} also has content in this scope`,
      ]);
    }
    entries.set(path, { ...part, content });
  }
  for (const [path, value] of entries) {
    const at = parts.get(path) ?? [];
    at.push({ scope, value });
    parts.set(path, at);
  }
}

/** Content, template and mode inherit separately until a link or an absence resets all three. */
function fileParts(path: string, parts: Scoped<Declaration>[]) {
  const active: Scoped<FilePart>[] = [];
  for (const group of scopeGroups(parts)) {
    const files = group.flatMap(({ scope, value }) => (isFile(value) ? [{ scope, value }] : []));
    if (files.length && ![...active, ...files].some((part) => part.value.content)) {
      throw new InvalidFleetFileError(`layers/${files[0]?.scope}/files.yaml`, [
        `${path} has a mode or template flag but no file content`,
      ]);
    }
    if (files.length !== group.length) {
      active.length = 0;
    }
    active.push(...files);
  }
  return active;
}

function resolveField<T>(
  path: string,
  name: string,
  choices: Scoped<string>[],
  variables: Variables,
  origins: Origin[],
  check: (path: string, value: unknown) => T,
) {
  const text = selectValue(choices, [path, name], origins);
  const source = `layers/${choices.at(-1)?.scope}/files.yaml`;
  const value = substituteValue(text, variables, `${source} ${path} ${name}`);
  try {
    return check(path, value);
  } catch (error) {
    throw new InvalidFleetFileError(source, [
      error instanceof Error ? error.message : String(error),
    ]);
  }
}

/** Identical copies in two tags may agree. Compare their text and the executable bit the plan uses. */
async function selectCopy(
  repo: string,
  path: string,
  copies: Scoped<LayerFile>[],
  origins: Origin[],
) {
  const tags = copies.filter((part) => isTag(part.scope));
  const chosen = copies.at(-1);
  if (chosen && isTag(chosen.scope) && tags.length > 1) {
    const contents = await Promise.all(
      tags.map(async ({ scope, value }) => {
        const { bytes, mode } = await readSource(repo, value.source);
        return { scope, value: { bytes, executable: (mode & 0o111) !== 0 } };
      }),
    );
    selectValue(contents, [path, 'content'], origins);
    return chosen.value;
  }
  return selectValue(copies, [path, 'content'], origins);
}

/** A child observed through the old link cannot safely be applied through the new one. */
function checkLinkAncestors(path: string, entries: ReadonlyMap<string, FileEntry>) {
  for (let end = path.indexOf('/', 2); end !== -1; end = path.indexOf('/', end + 1)) {
    const parent = path.slice(0, end);
    const entry = entries.get(parent);
    if (entry && 'link' in entry) {
      const target = childPath(entry.link, path.slice(end + 1));
      const remedy = target.startsWith('~/')
        ? `declare ${target} directly`
        : `the target is ${target}, so remove the nested declaration or use a home-relative destination`;
      throw new InvalidFleetFileError('layers/*/files.yaml', [
        `${path} is under the declared link ${parent}; ${remedy}`,
      ]);
    }
  }
}

export async function composeFiles(
  repo: string,
  declarations: FileParts,
  variables: Variables,
  origins: Origin[],
) {
  const files = new Map<string, LayerFile>();
  const entries = new Map<string, FileEntry>();
  const data: Record<string, unknown> = {};
  for (const [path, parts] of declarations) {
    const kinds = scopedField(parts, (value) =>
      'link' in value ? 'link' : 'state' in value ? 'absent' : 'file',
    );
    const kind = selectValue(kinds, [path, 'kind'], origins);
    const active = fileParts(path, parts);
    if (kind === 'absent') {
      entries.set(path, { state: 'absent' });
      continue;
    }
    if (kind === 'link') {
      const targets = scopedField(parts, (value) => ('link' in value ? value.link : undefined));
      entries.set(path, {
        link: resolveField(path, 'link', targets, variables, origins, linkTarget),
      });
      continue;
    }

    const modes = scopedField(active, (value) => value.mode);
    const templates = scopedField(active, (value) => value.template);
    const options: { mode?: number; template?: boolean } = {};
    if (modes.length) {
      options.mode = resolveField(path, 'mode', modes, variables, origins, fileMode);
    }
    if (templates.length) {
      options.template = selectValue(templates, [path, 'template'], origins);
    }
    if (templates.length || modes.length) {
      entries.set(path, options);
    }
    const key = `files/${path.slice(2)}`;
    const copies = scopedField(active, (value) =>
      value.content && 'copy' in value.content ? value.content.copy : undefined,
    );
    const rendered = scopedField(active, (value) =>
      value.content && 'data' in value.content ? value.content.data : undefined,
    );
    if (rendered.length) {
      if (copies.length) {
        throw new InvalidFleetFileError(`layers/*/${key}.yaml`, [
          `${path} is copied in ${copies.map((part) => part.scope).join(', ')} and rendered in ${rendered.map((part) => part.scope).join(', ')}. Declare it one way`,
        ]);
      }
      if (templates.length) {
        throw new InvalidFleetFileError('layers/*/files.yaml', [
          `${path} uses a template flag, which requires a plain file`,
        ]);
      }
      data[key] = composeValue(rendered, [key], origins, (text, scope, field) =>
        substituteScalar(
          text,
          variables,
          [`layers/${scope}/${key}.yaml`, ...field.slice(1)].join('.'),
        ),
      );
    } else {
      files.set(key, await selectCopy(repo, path, copies, origins));
    }
  }
  for (const path of declarations.keys()) {
    checkLinkAncestors(path, entries);
  }
  return { files, entries, data };
}
